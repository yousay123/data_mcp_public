import { numericRepairFeedback } from './numeric-content-repair.js';
import { parseQuantitativeJson } from './json-syntax.js';
import { safeNumericDrafts, safeNumericSourceAudit } from './quantitative-audit.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const policy = 'quantitative-v1';
const kernel = fileURLToPath(new URL('./verification/kernel.py', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
export function quantitativePolicyEnabled({ protectedResult, appId, runtimeConfig }) {
  const configured = runtimeConfig.value('DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID');
  return protectedResult === true && typeof configured === 'string' && /^cli_[a-z0-9]+$/.test(configured)
    && configured === appId;
}

function artifactSnapshot(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8*1024*1024) throw new Error('result_agent_numeric_artifact_invalid');
    const bytes = readFileSync(fd), after = fstatSync(fd);
    if (bytes.length !== stat.size || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs
      || stat.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error('result_agent_numeric_artifact_changed');
    return { bytes, digest: hash(bytes) };
  } finally { closeSync(fd); }
}

const artifactHash = path => artifactSnapshot(path).digest;

export function sealQuantitativeResult(markdown, files, source, status) {
  return { policy, sourceHash: hash(source), bodyHash: hash(markdown), status, verifiedScope: 'numeric-source-only',
    files: files.map(file => ({ path: file.path, filename: file.filename, digest: artifactHash(file.path) })) };
}

/** Private parent-side boundary. Never put this receipt or its paths in an outer
 * model response; ordinary receipt-only projection remains in control. */
export function assertQuantitativeSeal(authored) {
  const seal = authored.quantitativeSeal;
  if (!seal) return;
  if (seal.policy !== policy || (!['verified', 'partial', 'not_applicable'].includes(seal.status) || seal.verifiedScope !== 'numeric-source-only') || seal.bodyHash !== hash(authored.markdown)
    || seal.files.length !== authored.files.length || seal.files.some((entry, i) => entry.path !== authored.files[i].path
      || entry.filename !== authored.files[i].filename || entry.digest !== artifactHash(entry.path))) {
    throw new Error('result_agent_numeric_seal_changed');
  }
}

const repairFeedback = Symbol('numericRepairFeedback');

export async function verifyQuantitativeCandidate(options) {
  const originalFiles = options.files ?? [];
  const pinned = options.repairContent ? originalFiles.map(file => artifactHash(file.path)) : [];
  const originalSourceHash = hash(options.source);
  const initial = await verifyWithSyntaxAudit(options);
  const feedback = initial[repairFeedback]; delete initial[repairFeedback];
  const before = initial.audit.numericOmittedCount ?? 0;
  const budget = options.contentRepairBudget ?? { used: false };
  const withCounts = result => {
    Object.assign(result.audit, { numericContentRepairs: budget.used ? 1 : 0,
      numericOmittedBeforeRepair: budget.before ?? before,
      numericOmittedAfterRepair: budget.after ?? (result.audit.numericOmittedCount ?? 0) });
    return result;
  };
  const now = Date.now(), remaining = options.deadlineMs - now;
  if (!options.repairContent || !before || !feedback.length || budget.used || remaining < 2) return withCounts(initial);
  budget.used = true; budget.before = before;
  // Bound the entire optional pass, including verification, to half the time
  // still available. The other half keeps the sealed initial result deliverable.
  const deadlineMs = now + Math.floor(remaining / 2);
  const controller = new AbortController(); let timer, rejectWait;
  const assertPinned = () => {
    if (hash(options.source) !== originalSourceHash || originalFiles.some((file, i) => artifactHash(file.path) !== pinned[i]))
      throw new Error('result_agent_numeric_artifact_changed');
    assertQuantitativeSeal(initial);
  };
  const cleanGenerated = result => {
    for (const file of result?.files ?? []) if (!originalFiles.some(original => original.path === file.path))
      try { rmSync(file.path); } catch {}
  };
  const abort = () => { controller.abort(); rejectWait?.(new Error('result_agent_cli_stopped')); };
  const timeout = new Promise((_, reject) => {
    rejectWait = reject;
    timer = setTimeout(() => { controller.abort(); reject(new Error('result_agent_model_request_timeout')); }, Math.max(1, deadlineMs - Date.now()));
  });
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const attempt = (async () => {
    const candidate = await options.repairContent({ candidate: options.candidate, feedback, signal: controller.signal, deadlineMs });
    if (controller.signal.aborted || Date.now() >= deadlineMs) throw new Error('result_agent_model_request_timeout');
    assertPinned();
    if (typeof candidate !== 'string') throw new Error('result_agent_model_request_failed');
    const next = await verifyWithSyntaxAudit({ ...options, candidate, deadlineMs, signal: controller.signal,
      repairSyntax: undefined, draftStage: 'repair' });
    delete next[repairFeedback];
    if (controller.signal.aborted) { cleanGenerated(next); throw new Error('result_agent_model_request_timeout'); }
    // A malformed/empty revision is a failed repair, not a reason to replace
    // an already deliverable first draft with a source-table fallback.
    if (next.audit.numericDrafts.some(draft => draft.reasons.some(reason => ['invalid_candidate', 'no_deliverable_content'].includes(reason.code)))) {
      cleanGenerated(next); throw new Error('result_agent_model_request_failed');
    }
    return next;
  })();
  try {
    const next = await Promise.race([attempt, timeout]);
    assertPinned();
    budget.after = next.audit.numericOmittedCount ?? 0;
    const drafts = safeNumericDrafts([...initial.audit.numericDrafts, ...next.audit.numericDrafts]);
    if (budget.after > before) {
      cleanGenerated(next);
      initial.audit.numericDrafts = drafts;
      return withCounts(initial);
    }
    next.audit = { ...initial.audit, ...next.audit, numericDrafts: drafts };
    cleanGenerated(initial);
    return withCounts(next);
  } catch (error) {
    try { assertPinned(); } catch (corrupt) { cleanGenerated(initial); throw corrupt; }
    if (options.signal?.aborted || Date.now() >= options.deadlineMs || error.message === 'result_agent_parent_disconnected') {
      cleanGenerated(initial); throw error;
    }
    initial.audit.numericDrafts = safeNumericDrafts([...initial.audit.numericDrafts,
      { stage: 'repair', format: 'unavailable', status: 'failed', reasons: [{ kind: 'model', code: error.message === 'result_agent_model_request_timeout' ? 'model_request_timeout' : 'output_rejected' }] }]);
    return withCounts(initial);
  } finally {
    clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
  }
}

async function verifyWithSyntaxAudit(options) {
  const syntaxDiagnostics = {};
  try { return await verifyCandidate({...options,syntaxDiagnostics}); }
  catch(error) {
    if(syntaxDiagnostics.drafts?.length && !error.numericSyntaxAudit) {
      const code=({result_agent_numeric_verifier_failed:'verifier_failed',result_agent_timeout:'overall_timeout',
        result_agent_cli_stopped:'cancelled',result_agent_parent_disconnected:'parent_disconnected'})[error.message] || 'output_rejected';
      error.numericSyntaxAudit={numericStatus:'failed',numericSyntaxRepairs:1,
        numericSyntaxRepairMs:Math.max(0,Date.now()-syntaxDiagnostics.started),
        numericDrafts:safeNumericDrafts([...(error.numericDrafts||syntaxDiagnostics.drafts),
          {stage:'finalize',format:'unavailable',status:'failed',reasons:[{kind:'candidate',code}]}])};
    }
    throw error;
  }
}

async function verifyCandidate({ candidate, envelope, source, files, outbound, taskId, python = 'python3', deadlineMs, signal, partial = false, trustedResourceUrls = [], draftStage = 'initial', repairSyntax, syntaxRepairBudget = { used: false }, syntaxDiagnostics }) {
  if (Date.now() >= deadlineMs || signal?.aborted) throw new Error('result_agent_timeout');
  // Pin attachments before any asynchronous syntax repair. A corrected JSON
  // response cannot re-bless a pathname replaced while the model was running.
  const attachmentSnapshots = files.map(file => artifactSnapshot(file.path));
  let decoded = parseQuantitativeJson(candidate), prefix = [], syntaxAudit = {};
  if (decoded.format === 'invalid_json' && repairSyntax && !syntaxRepairBudget.used) {
    syntaxRepairBudget.used = true;
    const started = Date.now(); syntaxDiagnostics.started=started;
    prefix = [{ stage: draftStage, format: 'invalid_json', status: 'repair', reasons: [{kind:'candidate',code:'invalid_candidate'}] }];
    syntaxDiagnostics.drafts=prefix;
    try {
      const repaired = await repairSyntax({ candidate: decoded.text, offset: decoded.offset, signal });
      if(signal?.aborted) throw new Error('result_agent_cli_stopped');
      if(Date.now() >= deadlineMs) throw new Error('result_agent_timeout');
      const next = typeof repaired === 'string' ? parseQuantitativeJson(repaired) : null;
      // A syntax-only attempt must return JSON, never silently reinterpret it
      // as free Markdown. Structural/content checks remain the same afterwards.
      if (next && ['json','fenced_json'].includes(next.format)) decoded = next;
      draftStage = 'syntax';
    } catch (error) {
      const fatal = Date.now() >= deadlineMs || signal?.aborted
        || !['result_agent_model_request_failed','result_agent_model_request_timeout'].includes(error.message);
      const code = ({result_agent_model_request_failed:'model_request_failed',result_agent_model_request_timeout:'model_request_timeout',
        result_agent_http_401:'authentication_failed',result_agent_http_403:'authentication_failed',
        result_agent_cli_stopped:'cancelled',result_agent_timeout:'overall_timeout',result_agent_parent_disconnected:'parent_disconnected'})[error.message] || 'output_rejected';
      prefix.push({stage:'syntax',format:'unavailable',status:'failed',reasons:[{kind:'model',code}]});
      if (fatal) {
        error.numericSyntaxAudit = { numericStatus:'failed', numericDrafts:safeNumericDrafts(prefix), numericSyntaxRepairs:1, numericSyntaxRepairMs:Math.max(0,Date.now()-started) };
        throw error;
      }
      draftStage = 'fallback';
    }
    syntaxAudit = { numericSyntaxRepairs:1, numericSyntaxRepairMs:Math.max(0,Date.now()-started) };
  }
  const { parsed, format } = decoded;
  const attachments = attachmentSnapshots.map(snapshot => ({ data: snapshot.bytes.toString('base64') }));
  const localImages = files.map(file => encodeURIComponent(file.filename));
  const request = JSON.stringify({ envelope, candidate: parsed, partial, attachments, resource_urls: [...trustedResourceUrls, ...localImages] });
  const result = await new Promise((resolve, reject) => {
    // A fresh allowlisted env ignores task/user PYTHONPATH. Only shipped trusted code is imported;
    // charts.py is imported explicitly by kernel.py from its own directory.
    const child = spawn(python, ['-E', '-s', '-B', kernel], { cwd: dirname(kernel), env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8',
      MPLCONFIGDIR: join(outbound, '.numeric-mpl-cache') }, stdio: ['pipe', 'pipe', 'pipe'], signal });
    const timer = setTimeout(() => child.kill('SIGKILL'), Math.max(1, Math.min(30000, deadlineMs - Date.now())));
    let text = '', bytes = 0;
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 24*1024*1024) child.kill('SIGKILL'); else text += chunk; });
    // Warnings from ordinary rendering can include source labels; stay private.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.once('error', () => { clearTimeout(timer); reject(new Error('result_agent_numeric_verifier_failed')); });
    child.once('close', code => {
      clearTimeout(timer);
      if (Date.now() >= deadlineMs || signal?.aborted) { reject(new Error('result_agent_timeout')); return; }
      try {
        if (code !== 0 || bytes > 24*1024*1024) throw new Error();
        const value = JSON.parse(text);
        if (value.policy !== policy || !['verified', 'partial', 'repair', 'not_applicable'].includes(value.status)) throw new Error();
        resolve(value);
      } catch { reject(new Error('result_agent_numeric_verifier_failed')); }
    });
    child.stdin.end(request);
  });
  const numericDrafts = safeNumericDrafts([...prefix, { stage: draftStage, format, status: result.status, reasons: result.errors }]);
  if(prefix.length) syntaxDiagnostics.drafts=numericDrafts;
  if (result.status === 'repair') {
    const error = new Error('result_agent_numeric_validation_failed');
    error.numericFeedback = result.errors; error.numericCandidate = candidate; error.numericDrafts = numericDrafts;
    throw error;
  }
  if (Date.now() >= deadlineMs || signal?.aborted) throw new Error('result_agent_timeout');
  let markdown = result.markdown;
  const generated = [];
  try {
    for (const chart of result.charts) {
      const filename = `verified-${chart.id}.png`, path = join(outbound, `result-agent-${taskId}-${randomUUID()}-${filename}`);
      const bytes = Buffer.from(chart.image_base64, 'base64');
      if (bytes.length > 8*1024*1024 || !bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('result_agent_numeric_chart_invalid');
      writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
      generated.push({ path, filename, type: 'chart' });
      const marker = `{{verified_chart:${chart.id}}}`;
      const placed = `${chart.caption ? `> ${chart.caption}\n\n` : ''}![${result.source_complete === false ? '结果不完整的数据图' : '已核验数据图'}](${filename})`;
      markdown = markdown.includes(marker) ? markdown.replaceAll(marker, placed) : markdown + '\n\n' + placed;
    }
    // Existing arbitrary outputs remain available. They are not certified by a
    // model-provided ledger/hash and cannot silently inherit the verified badge.
    // Only explicit Markdown destinations count as references, never a bare
    // filename or a substring. Use the retained body, before appending images.
    const referenced = file => {
      const targets = new Set([file.filename, encodeURIComponent(file.filename)]);
      return [...markdown.matchAll(/!?\[[^\]\r\n]*\]\(<?([^\s<>]+)>?(?:[ \t]+["'][^\r\n]*["'])?\)/g)]
        .some(match => targets.has(match[1]));
    };
    const images = files.filter((file,index)=>result.image_attachments.includes(index));
    const omittedImages = generated.length ? images.filter(file=>!referenced(file)) : [];
    const accepted = images.filter(file=>!omittedImages.includes(file));
    const discardedFiles = files.filter(file=>!accepted.includes(file));
    // Even omitted files must not be mutated after the verifier's snapshot.
    files.forEach((file,index)=>{
      if(artifactHash(file.path)!==attachmentSnapshots[index].digest) throw new Error('result_agent_numeric_artifact_changed');
    });
    for (const file of accepted) {
      const safeName = file.filename.replace(/[\\`*_{}[\]<>|!#]/g, '\\$&').replace(/[\r\n]/g,' ');
      markdown += `\n\n图表未经程序核验：${safeName}`;
      if (!referenced(file)) markdown += `\n\n![未核验图表](${encodeURIComponent(file.filename)})`;
    }
    if(discardedFiles.some(file=>!omittedImages.includes(file)))markdown += '\n\n所请求的自由附件尚未接入程序核验，未交付；已保留可核验的正文及表格。原样 Excel 可使用现有服务端导出路径。';
    const combined = [...accepted, ...generated];
    if (new Set(combined.map(file=>file.filename)).size !== combined.length) throw new Error('result_agent_numeric_artifact_invalid');
    if (combined.length > 6 || combined.reduce((n, file) => n + fstatFileSize(file.path), 0) > 16*1024*1024) throw new Error('result_agent_numeric_artifact_capacity');
    if (markdown.length > 50000) throw new Error('result_agent_numeric_artifact_capacity');
    const certificationStatus = accepted.length || discardedFiles.some(file=>!omittedImages.includes(file)) ? 'partial' : result.status;
    const seal = sealQuantitativeResult(markdown, combined, source, certificationStatus);
    for (let index = 0; index < accepted.length; index++) {
      const originalIndex = files.indexOf(accepted[index]);
      if (seal.files[index].digest !== attachmentSnapshots[originalIndex].digest) throw new Error('result_agent_numeric_artifact_changed');
    }
    return { markdown, files: combined, discardedFiles, quantitativeSeal: seal, [repairFeedback]: numericRepairFeedback(result.errors),
      audit: { numericStatus: certificationStatus, numericFacts: result.fact_count, numericTables: result.table_count,
        numericSourceAudit: safeNumericSourceAudit(result.source_audit),
        numericOmittedCount: result.omitted_count ?? 0,
        numericCharts: generated.length, numericUnverifiedFiles: accepted.length, numericOmittedImages: omittedImages.length, ...syntaxAudit, numericDrafts } };
  } catch (error) {
    for (const file of generated) try { rmSync(file.path); } catch {}
    throw error;
  }
}
function fstatFileSize(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return fstatSync(fd).size; } finally { closeSync(fd); }
}

export function appendQuantitativeStorageNotice(authored) {
  assertQuantitativeSeal(authored);
  authored.markdown += '\n\n> 本次结果未能保存，后续追问暂不可用。';
  if (authored.quantitativeSeal) authored.quantitativeSeal = { ...authored.quantitativeSeal, bodyHash: hash(authored.markdown) };
}
