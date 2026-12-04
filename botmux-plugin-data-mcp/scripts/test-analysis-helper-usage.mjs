import assert from 'node:assert/strict';
import { mkdtempSync, openSync, closeSync, writeFileSync, renameSync, symlinkSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAnalysisHelperUsage, safeAnalysisHelperUsage } from '../src/result-agent/analysis-helper-usage.js';
import { ResultStore } from '../src/mcp/result-store.js';

const root = mkdtempSync(join(tmpdir(), 'helper-audit-'));
const file = join(root, 'usage'), source = join(root, 'private');
writeFileSync(file, '{"use":"summarize","PRIVATE_COLUMN":"PRIVATE_VALUE"}\n{"skip":"missing_date"}\n{"custom":"ranking"}\n');
const fd = openSync(file, 'r');
try {
  const usage = readAnalysisHelperUsage(fd);
  assert.deepEqual(usage, { status: 'available', functions: { summarize: 1 }, skipped: { missing_date: 1 }, customSelfReported: { ranking: 1 } });
  assert(!JSON.stringify(usage).includes('PRIVATE'));
  writeFileSync(source, '{"use":"chart"}\n'.repeat(5));
  renameSync(file, join(root, 'original'));
  symlinkSync(source, file);
  const pinned = readAnalysisHelperUsage(fd);
  assert.equal(pinned.functions.summarize, 1);
  assert.equal(pinned.functions.chart, undefined, 'model replacement path must never be followed');
  writeFileSync(join(root, 'original'), '{"use":"'+ 'PRIVATE'.repeat(20000) +'"}\n');
  const bounded = readAnalysisHelperUsage(fd);
  assert.equal(bounded.status, 'partial');
  assert.deepEqual(bounded.functions, {});
  assert(!JSON.stringify(bounded).includes('PRIVATE'));
  writeFileSync(join(root, 'original'), '{"use":"chart"}\n{"skip":"private_reason"}\n{"custom":"PRIVATE_VALUE"}\n{"use":4}\n{bad');
  assert.deepEqual(readAnalysisHelperUsage(fd), { status: 'partial', functions: { chart: 1 }, skipped: {}, customSelfReported: {} });
  assert.equal(readAnalysisHelperUsage(-999).status, 'unavailable');
  const dirty = { ...usage, PRIVATE_COLUMN: 'PRIVATE_VALUE', functions: { summarize: 2, PRIVATE_VALUE: 8, chart: 1.5, check: -1 },
    skipped: { missing_date: 1, PRIVATE_REASON: 3 }, customSelfReported: { ranking: 1, PRIVATE_VALUE: 4 } };
  const safe = safeAnalysisHelperUsage(dirty);
  assert.deepEqual(safe.functions, { summarize: 2 });
  const store = new ResultStore({ pluginHome: join(root, 'store'), secret: 'synthetic_secret_for_audit'.repeat(2) });
  store.audit({ appId: 'cli_synthetic', unionId: 'on_synthetic', sessionId: 'synthetic' }, 'om_synthetic', '', 1, 'result_agent_succeeded', Date.now(), { analysisHelperUsage: dirty });
  const persisted = readFileSync(store.auditPath, 'utf8');
  assert(!persisted.includes('PRIVATE'));
  assert.deepEqual(JSON.parse(persisted).analysis_helper_usage, safe);
  console.log('helper telemetry: pinned descriptor, bounded input, fixed enum keys/values, self-report distinction and persistent re-filter passed');
} finally { closeSync(fd); rmSync(root, { recursive: true, force: true }); }
