import { safeNumericDrafts, safeNumericSourceAudit, safeFileEvidenceSkipReasons, safeNumericOmittedTypes } from './quantitative-audit.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const policy = 'numeric-source-v2';
const checker = fileURLToPath(new URL('./verification/numeric_check.py', import.meta.url));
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

export async function verifyQuantitativeCandidate({ candidate, envelope, source, files, python = 'python3', deadlineMs, signal, trustedResourceUrls = [], draftStage = 'initial', executionSources = {} }) {
  if (Date.now() >= deadlineMs || signal?.aborted) throw new Error('result_agent_timeout');
  const snapshots = files.map(file => artifactSnapshot(file.path));
  const request = JSON.stringify({ envelope, candidate,
    execution_outputs: executionSources.outputs || [], execution_incomplete: executionSources.incomplete === true,
    resource_urls: [...trustedResourceUrls, ...files.flatMap(file => [file.filename, encodeURIComponent(file.filename)])] });
  const result = await new Promise((resolve, reject) => {
    const child = spawn(python, ['-E', '-s', '-B', checker], { cwd: dirname(checker),
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'], signal });
    const timer = setTimeout(() => child.kill('SIGKILL'), Math.max(1, Math.min(30000, deadlineMs - Date.now())));
    let text = '', bytes = 0;
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 1024 * 1024) child.kill('SIGKILL'); else text += chunk; });
    child.stderr.resume(); child.stdin.on('error', () => {});
    child.once('error', () => { clearTimeout(timer); reject(new Error('result_agent_numeric_verifier_failed')); });
    child.once('close', code => {
      clearTimeout(timer);
      if (Date.now() >= deadlineMs || signal?.aborted) return reject(new Error('result_agent_timeout'));
      try {
        const value = JSON.parse(text);
        if (code !== 0 || value.policy !== policy || !['verified', 'partial', 'not_applicable'].includes(value.status)) throw new Error();
        resolve(value);
      } catch { reject(new Error('result_agent_numeric_verifier_failed')); }
    });
    child.stdin.end(request);
  });
  if (Date.now() >= deadlineMs || signal?.aborted) throw new Error('result_agent_timeout');
  files.forEach((file, index) => {
    if (artifactHash(file.path) !== snapshots[index].digest) throw new Error('result_agent_numeric_artifact_changed');
  });
  // Preserve the common attachment workflow; source checking does not certify
  // image/workbook contents or impose a second file-generation protocol.
  let markdown = result.markdown;
  if (files.some(file => file.type === 'chart')) markdown += '\n\n图表未经程序核验。';
  if (markdown.length > 50000) throw new Error('result_agent_numeric_artifact_capacity');
  const seal = sealQuantitativeResult(markdown, files, source, result.status);
  files.forEach((file, index) => {
    if (seal.files[index].digest !== snapshots[index].digest) throw new Error('result_agent_numeric_artifact_changed');
  });
  return { markdown, files, quantitativeSeal: seal,
    audit: { numericStatus: result.status, numericOmittedCount: result.omitted_count,
      numericOmittedTypes: safeNumericOmittedTypes(result.omitted_types),
      numericFileEvidenceSkipReasons: safeFileEvidenceSkipReasons(executionSources.fileSkipReasons),
      numericSourceAudit: safeNumericSourceAudit(result.source_audit),
      numericExecutionCommands: executionSources.commandCount || 0, numericExecutionFiles: executionSources.fileCount || 0,
      numericDrafts: safeNumericDrafts([{ stage: draftStage, format: 'markdown', status: result.status, reasons: result.errors }]) } };
}

export function appendQuantitativeStorageNotice(authored) {
  assertQuantitativeSeal(authored);
  authored.markdown += '\n\n> 本次结果未能保存，后续追问暂不可用。';
  if (authored.quantitativeSeal) authored.quantitativeSeal = { ...authored.quantitativeSeal, bodyHash: hash(authored.markdown) };
}
