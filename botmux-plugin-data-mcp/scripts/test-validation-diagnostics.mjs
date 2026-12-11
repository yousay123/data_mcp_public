import assert from 'node:assert/strict';
import { safeValidationDiagnostics, validationExceptionGuidance, validationFailureReceipt } from '../src/mcp/validation-diagnostics.js';

// Independently constructed scalars/canaries; no incident SQL, records or IDs.
const probeId = `metadata_probe_query_${'ab'.repeat(16)}`;
const marker = 'SYNTHETIC_PRIVATE_DIAGNOSTIC';
const issue = {
  code: 'sql_error', severity: 'error', message: marker, suggested_action: marker,
  ck_error_name: 'NO_COMMON_TYPE', ck_error_code: 386, http_status: 500,
  failure_stage: 'query_access_probe', probe_query_id: probeId, retryable: false,
  elapsed_ms: 125,
};
assert.deepEqual(safeValidationDiagnostics(issue), {
  failure_stage: 'query_access_probe', probe_query_id: probeId,
  http_status: 500, ck_error_code: 386, ck_error_name: 'NO_COMMON_TYPE', retryable: false,
  elapsed_ms: 125,
});
const safe = validationFailureReceipt({ status: 'validation_error', issues: [issue], rows: [marker], tables: [marker] });
assert.equal(safe.error_code, 'sql_error');
assert.equal(safe.issues[0].ck_error_code, 386);
assert.equal(safe.issues[0].ck_error_name, 'NO_COMMON_TYPE');
assert.equal(safe.issues[0].probe_query_id, probeId);
assert.equal(safe.issues[0].retryable, false);
assert(!JSON.stringify(safe).includes(marker));
assert.equal(validationExceptionGuidance({ ...issue, retryable: true }).retryable, false);

for (const [key, invalid] of [
  ['failure_stage', marker], ['probe_query_id', marker], ['probe_query_id', `${probeId}\n`],
  ['http_status', '500'], ['http_status', 600], ['http_status', NaN],
  ['ck_error_code', '386'], ['ck_error_code', -1], ['ck_error_code', 1.5],
  ['ck_error_code', 1000000], ['ck_error_name', marker],
  ['ck_error_name', { toString: () => 'NO_COMMON_TYPE' }], ['retryable', 'true'],
  ['elapsed_ms', '125'], ['elapsed_ms', -1], ['elapsed_ms', Infinity], ['elapsed_ms', 86400001],
]) {
  assert(!Object.hasOwn(safeValidationDiagnostics({ ...issue, [key]: invalid }), key), key);
}
for (const value of [null, [], {}, { code: '__proto__' }, { code: marker }]) {
  assert.equal(validationExceptionGuidance(value), undefined);
  assert.deepEqual(validationFailureReceipt({ issues: [value] }), { status: 'validation_error' });
}
for (const [code, name, retryable] of [
  ['sql_error', 'NO_COMMON_TYPE', false],
  ['resource_limit_exceeded', 'MEMORY_LIMIT_EXCEEDED', false],
  ['resource_limit_exceeded', 'TOO_MANY_SIMULTANEOUS_QUERIES', true],
  ['resource_limit_exceeded', 'TIMEOUT_EXCEEDED', false],
  ['resource_limit_exceeded', 'TOO_SLOW', false],
  ['resource_limit_exceeded', 'QUOTA_EXCEEDED', false],
  ['resource_limit_exceeded', 'TOO_MANY_ROWS_OR_BYTES', false],
  ['permission_denied', 'ACCESS_DENIED', false],
  ['datasource_unreachable', undefined, true],
  ['datasource_timeout', undefined, true],
  ['datasource_error', undefined, false],
  ['internal_error', undefined, false],
]) {
  const result = validationFailureReceipt({ issues: [{ ...issue, code, ck_error_name: name, retryable: true }] });
  assert.equal(result.error_code, code);
  assert.equal(result.issues[0].retryable, retryable);
  assert(!JSON.stringify(result).includes(marker));
}
console.log('validation diagnostics: controlled identity, retry policy and hostile-field rejection passed');
