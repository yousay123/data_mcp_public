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
const {masked_message:safeMessage,...structured}=safe;
assert.deepEqual(structured, {status:'validation_error',issue_codes:['sql_error'],ck_error_code:386,ck_error_name:'NO_COMMON_TYPE',retryable:false});
assert.equal(typeof safeMessage,'string');assert(safeMessage.length>0);
assert(!JSON.stringify(safe).includes(marker));
assert.equal(validationExceptionGuidance({ ...issue, retryable: true }).retryable, false);

for (const [key, invalid] of [
  ['failure_stage', marker], ['probe_query_id', marker], ['probe_query_id', `${probeId}\n`],
  ['http_status', '500'], ['http_status', 600], ['http_status', NaN],
  ['ck_error_code', '386'], ['ck_error_code', 1.5],
  ['ck_error_code', Number.MAX_SAFE_INTEGER + 1], ['ck_error_name', 'invalid name'],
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
  const result = validationFailureReceipt({ status:'validation_error', issues: [{ ...issue, code, ck_error_name: name, retryable: true }] });
  assert.deepEqual(result.issue_codes, [code]);
  assert.equal(result.retryable, true);
  assert(!JSON.stringify(result).includes(marker));
}
console.log('validation diagnostics: controlled identity, retry policy and hostile-field rejection passed');

assert.equal(safeValidationDiagnostics({ck_error_name:'SYNTHETIC_FUTURE_ENGINE_ERROR',ck_error_code:1000001}).ck_error_name,'SYNTHETIC_FUTURE_ENGINE_ERROR');
assert.equal(safeValidationDiagnostics({ck_error_code:-1}).ck_error_code,-1);
const { readFileSync } = await import('node:fs');
const { maskValidationMessage } = await import('../src/mcp/validation-message-mask.js');
const vectors = JSON.parse(readFileSync(new URL('../../tests/fixtures/validation-mask-vectors.json', import.meta.url), 'utf8'));
for (const vector of vectors) {
  const masked = maskValidationMessage(vector.error, vector.sql);
  assert(masked, vector.name);
  for (const value of vector.absent) assert(!masked.includes(value), `${vector.name}: ${value}`);
  for (const value of vector.present) assert(masked.includes(value), `${vector.name}: ${value}`);
  assert.equal(maskValidationMessage(masked, vector.sql), masked, vector.name);
  const flat = validationFailureReceipt({status:'validation_error',issues:[{...issue,masked_message:vector.error.slice(0,300)}]},vector.sql);
  assert.equal(flat.masked_message,safeMessage,vector.name);
  for (const value of vector.absent) assert(!flat.masked_message.includes(value),vector.name);
}
for (const patch of [{ck_error_name:'bad name'}, {ck_error_code:'386'}, {extra:'SYNTHETIC_PRIVATE'}, {issue_codes:['unknown_field']}, {retryable:'yes'}]) {
  assert.deepEqual(validationFailureReceipt({...safe,...patch}),{status:'validation_error'});
}
console.log('request-bound masking vectors and strict protected failure format passed');

const encodedMessages = ['$%&#:;<=@*+,-/(): while executing String.',
  'String Float64 Decimal UInt64 cast sum count Date Tuple', 'Unknown identifier SYNTH_DICT_B'];
for(const message of encodedMessages){
  assert.equal(validationFailureReceipt({...safe,masked_message:message}).masked_message,safeMessage);
  const result=validationFailureReceipt({status:'validation_error',issues:[{...issue,masked_message:message}]},
    'SELECT 1 AS SYNTH_DICT_A,2 AS SYNTH_DICT_B');
  assert.equal(result.masked_message,safeMessage);
}
console.log('protected summaries discard punctuation, word and SQL-identifier encodings');
