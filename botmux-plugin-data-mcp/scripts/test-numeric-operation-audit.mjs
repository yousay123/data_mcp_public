import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { safeNumericDrafts, safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
import { numericRepairFeedback } from '../src/result-agent/numeric-content-repair.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { quantitativeTestPython } from './quantitative-test-python.mjs';

assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const root = mkdtempSync(join(tmpdir(), 'numeric-operation-audit-'));
// Independent index/cent formula and invented privacy canaries; no query data.
const secret = 'SYNTHETIC_PRIVATE_CANARY';
const envelope = { manifest: { columns: [{ name: secret, type: 'Decimal(18,2)' }] },
  rows: [1, 2, 3].map(n => ({ [secret]: (n * 175 / 100).toFixed(2) })) };
const source = { op: 'source' };
const sum = { op: 'sum', input: source, column: secret };
const definition = expression => ({ expression });
const candidate = { schema_version: 1, markdown: '独立结论保留。{{fact:good}}。', facts: {
  good: definition(sum),
  unknown: definition({ op: 'percent', left: { op: secret, input: { op: 'filter', input: source,
    condition: { op: 'eq', column: secret, value: secret } } }, right: sum }),
  column: definition({ op: 'mean', input: source, column: secret + '_MISSING' }),
  parameter: definition({ op: 'mean', input: source, column: secret, sample: secret }),
  insufficient: definition({ op: 'stddev', input: { op: 'limit', input: source, count: 1 }, column: secret }),
  literal: definition({ op: 'sum', input: { op: 'filter', input: source,
    condition: { op: 'eq', column: secret, value: { op: secret } } }, column: secret }) } };
for (const id of ['unknown', 'column', 'parameter', 'insufficient', 'literal', secret]) candidate.markdown += `\n无效项 {{fact:${id}}}。`;
candidate.markdown += `\n{{table:${secret}}}\n{{chart:${secret}}}`;
const kernel = fileURLToPath(new URL('../src/result-agent/verification/kernel.py', import.meta.url));
const evaluate = () => JSON.parse(execFileSync(quantitativeTestPython(), ['-E', '-s', '-B', kernel], {
  input: JSON.stringify({ envelope, candidate, partial: true }), env: { ...process.env, MPLCONFIGDIR: root } }));
const chosen = process.argv[2];
const cases = {
  async kernel() {
    const result = evaluate();
    const errors = result.errors.filter(e => e.code === 'unsupported_or_invalid_definition');
    assert.deepEqual(errors.map(e => [e.id, e.operations]), [
      ['unknown', ['eq', 'filter', 'percent', 'source', 'sum', 'unknown']],
      ['column', ['mean', 'source']], ['parameter', ['mean', 'source']],
      ['insufficient', ['limit', 'source', 'stddev']], ['literal', ['eq', 'filter', 'source', 'sum']] ]);
    assert.deepEqual(result.errors.filter(e => e.code === 'missing_reference').map(e => e.referenceKind),
      ['fact', 'fact', 'fact', 'fact', 'fact', 'fact', 'table', 'chart']);
    assert.equal(result.status, 'partial'); assert.equal(result.fact_count, 1);
    assert.equal(result.omitted_count, 6); assert(result.markdown.includes('10.50'));
    assert(result.markdown.startsWith('独立结论保留。'));
    assert.deepEqual(numericRepairFeedback(errors)[0], { code: 'unsupported_or_invalid_definition', factId: 'unknown' },
      'internal revision feedback remains enums and fact id only');
    // Every named operation is represented, even below an unknown root or in
    // grouped/select definitions and predicate branches. Literal data is skipped.
    const all = 'source filter select aggregate sort limit and or eq ne gt ge lt le is_null not_null sum count count_distinct min max mean stddev range argmin argmax value add subtract multiply divide percent field weekday literal'.split(' ');
    let expression = { op: secret, input: source };
    for (const op of all) expression = { op, left: expression };
    candidate.facts.unknown = definition({ op: secret, input: { op: 'aggregate', columns: { [secret]: expression },
      condition: { op: 'and', conditions: [{ op: 'not_null' }] } } });
    const diagnostic = evaluate().errors.find(e => e.id === 'unknown');
    assert.deepEqual(diagnostic.operations, [...all, 'unknown'].sort());
    const projected = safeNumericDrafts([{ stage: 'initial', format: 'json', status: 'partial', reasons: [diagnostic] }]);
    assert.deepEqual(projected[0].reasons[0].operations, diagnostic.operations,
      'all recognized operations must survive the audit boundary');
  },
  async whitelist() {
    const reason = { kind: 'fact', code: 'unsupported_or_invalid_definition', id: secret,
      column: secret, value: secret, model: secret, operations: ['sum', secret, 'unknown', 'sum', null, {}, 'percent', 'x'.repeat(10000)],
      referenceKind: secret, detail: secret };
    const draft = { stage: 'initial', format: 'json', status: 'partial', reasons: [reason,
      ...['fact', 'table', 'chart', secret].map(referenceKind => ({ kind: 'narrative', code: 'missing_reference',
        referenceKind, id: secret, operations: [secret] }))], raw: secret };
    const safe = safeNumericDrafts([draft]);
    assert.deepEqual(safe[0].reasons, [
      { kind: 'fact', code: reason.code, operations: ['percent', 'sum', 'unknown'] },
      ...['fact', 'table', 'chart'].map(referenceKind => ({ kind: 'narrative', code: 'missing_reference', referenceKind })),
      { kind: 'narrative', code: 'missing_reference' } ]);
    assert(!JSON.stringify(safe).includes(secret));
    assert(!JSON.stringify(safe).includes('x'.repeat(100)));
    assert.deepEqual(safeNumericDrafts(safe), safe, 'repeated projections retain safe diagnostics');
  },
  async counts() {
    const draft = { stage: 'initial', format: 'json', status: 'partial', reasons: Array.from({ length: 137 },
      () => ({ kind: 'fact', code: 'unsupported_or_invalid_definition', operations: ['sum'], id: secret })) };
    const safe = safeNumericDrafts([draft]);
    assert.equal(safe[0].reasonCount, 137); assert.equal(safe[0].reasons.length, 64);
    assert.deepEqual(safeNumericDrafts(safe), safe, 'truncated total survives the storage projection');
    assert.equal(safeNumericDrafts(Array(9).fill(draft)).length, 4);
    for (const count of [-1, Infinity, 50001, secret]) {
      assert.equal(safeNumericDrafts([{ ...draft, reasonCount: count }])[0].reasonCount, 137);
    }
    const withNoise = safeNumericDrafts([{ ...draft, reasons: [{ kind: secret, code: secret }, ...draft.reasons] }]);
    assert.equal(withNoise[0].reasonCount, 137, 'count only allowlisted reasons');
  },
  async persisted() {
    const result = await verifyQuantitativeCandidate({ candidate: JSON.stringify(candidate), envelope,
      source: Buffer.from(JSON.stringify(envelope)), files: [], outbound: root, taskId: randomUUID(),
      python: quantitativeTestPython(), deadlineMs: Date.now() + 30000, partial: true });
    assertQuantitativeSeal(result);
    const store = new ResultStore({ pluginHome: root, secret: 'S'.repeat(32) });
    store.audit({ appId: 'cli_synthetic', unionId: 'on_synthetic', sessionId: 'synthetic' }, randomUUID(), '', null,
      'result_agent_succeeded', Date.now(), result.audit);
    const saved = JSON.parse(readFileSync(store.auditPath, 'utf8').trim().split('\n').at(-1)).numeric_verification;
    assert.deepEqual(saved, safeQuantitativeAudit(result.audit));
    assert.equal(saved.numericDrafts[0].reasonCount, 13);
    assert.deepEqual(saved.numericDrafts[0].reasons[0].operations, ['eq', 'filter', 'percent', 'source', 'sum', 'unknown']);
    assert(saved.numericDrafts[0].reasons.some(e => e.referenceKind === 'chart'));
    assert(!JSON.stringify(saved).includes(secret));
    assert(!JSON.stringify(saved).includes('10.50')); assert(!JSON.stringify(saved).includes('1.75'));
  }
};
try {
  // Each case gets the unchanged fixture, including when running all cases.
  const original = structuredClone(candidate);
  for (const [name, run] of Object.entries(cases)) if (!chosen || chosen === name) {
    Object.assign(candidate, structuredClone(original));
    await run(); console.log('numeric operation audit: ' + name + ' passed');
  }
} finally { rmSync(root, { recursive: true, force: true }); }
