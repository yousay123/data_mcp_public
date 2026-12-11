import assert from 'node:assert/strict';
import { receiptOnlyEnabled, receiptOnlyPayload, receiptOnlyToolResult } from '../src/mcp/receipt-only-egress.js';
import { userFailureMarkdown } from '../src/mcp/user-failure-delivery.js';

for (const [failure, category] of [
  [{error_code:'ck_47',quality_warnings:['Unknown identifier PRIVATE_FIELD in db.orders']},'sql_error'],
  [{error_code:'unknown_column',issues:[{message:'Unknown column private_column'}]},'sql_error'],
  [{error_code:'permission_denied',issues:[{message:'SELECT denied on private_db.orders'}]},'permission_denied'],
  [{error_code:'query_timeout'},'timeout'],
  [{error_name:'MEMORY_LIMIT_EXCEEDED'},'result_limit'],
  [{error_code:'result_agent_failed'},'processing_failed'],
  [{error_code:'result_agent_external_tool_outcome_unknown'},'delivery_uncertain'],
]) {
  const markdown=userFailureMarkdown(failure);
  assert(markdown.includes(category));
  for(const text of failure.quality_warnings||[])assert(markdown.includes(text));
  for(const issue of failure.issues||[])assert(markdown.includes(issue.message));
  assert.deepEqual(receiptOnlyPayload('deliver_query_result_for_user',failure),{status:'submitted'});
}
const secretCard=userFailureMarkdown({message:'password=private-password Bearer private-token'});
assert(!secretCard.includes('private-password'));assert(!secretCard.includes('private-token'));

const capable = { hostCapabilities: ['result_delivery_receipt_only_v1'] };
for (const mode of ['single', 'dual']) {
  for (const policy of ['', 'legacy', 'receipt-only']) {
    for (const caller of [{}, capable]) {
      assert.equal(receiptOnlyEnabled(mode, caller, policy), mode === 'dual'
        && (policy === 'receipt-only' || (!policy && caller === capable)));
    }
  }
}
const deliveryId = 'data-result-12345678-1234-1234-1234-123456789abc';
const payload = body => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
const publicBody = (name, body) => JSON.parse(receiptOnlyToolResult(name, payload(body)).content[0].text);
// Independently synthetic diagnostic fixtures, not live validation records.
const validationIssue = {code:'sql_error',severity:'error',ck_error_name:'NO_COMMON_TYPE',
  ck_error_code:386,http_status:500,elapsed_ms:125,retryable:false,
  probe_query_id:`metadata_probe_query_${'ef'.repeat(16)}`,failure_stage:'query_access_probe',
  message:'SYNTHETIC_PRIVATE_DRIVER',suggested_action:'SYNTHETIC_PRIVATE_DRIVER'};
const validationReceipt=publicBody('validate_sql_for_user',{status:'validation_error',issues:[validationIssue]});
assert.equal(validationReceipt.error_code,'sql_error');
assert.equal(validationReceipt.issues[0].ck_error_code,386);
assert.equal(validationReceipt.issues[0].probe_query_id,validationIssue.probe_query_id);
assert.equal(validationReceipt.issues[0].retryable,false);
assert.equal(validationReceipt.issues[0].elapsed_ms,125);
assert(!JSON.stringify(validationReceipt).includes('SYNTHETIC_PRIVATE_DRIVER'));
const mixedValidation=publicBody('validate_sql_for_user',{status:'validation_error',issues:[
  {code:'unknown_table',message:'SYNTHETIC_PRIVATE_SCHEMA'},validationIssue,
]});
assert.equal(mixedValidation.error_code,'sql_validation_failed');
assert.equal(mixedValidation.omitted_issue_count,1);
assert.equal(mixedValidation.issues.length,1);
assert(!JSON.stringify(mixedValidation).includes('SYNTHETIC_PRIVATE_SCHEMA'));
const truncatedValidation=publicBody('validate_sql_for_user',{status:'validation_error',
  omitted_issue_count:5,issues:Array.from({length:20},()=>validationIssue)});
assert.equal(truncatedValidation.error_code,'sql_validation_failed');
assert.equal(truncatedValidation.omitted_issue_count,5);
assert.equal(truncatedValidation.issues.length,20);
for(const invalidCount of [-1,'5',Infinity,1.5,1000001]){
  const result=publicBody('validate_sql_for_user',{status:'validation_error',
    omitted_issue_count:invalidCount,issues:[validationIssue]});
  assert.equal(result.error_code,'sql_error');
  assert(!Object.hasOwn(result,'omitted_issue_count'));
}
const resultTools = ['deliver_query_result_for_user', 'continue_query_result_for_user',
  'get_query_delivery_status_for_user', 'inspect_registered_resources_for_user',
  'run_query_for_user'];
for (const name of resultTools) {
  for (const status of ['success', 'failed', 'timeout', 'empty', 'sql_error', 'host_status_required']) {
    assert.equal(JSON.stringify(receiptOnlyToolResult(name, payload({ status, deliveryId,
      messageId: 'om_safe', rows: ['PRIVATE_ROW'], row_count: status === 'empty' ? 0 : 42,
      error_code: 'PRIVATE_DB_ERROR' }))), JSON.stringify(payload({ status: 'submitted' })));
  }
}
for (const name of ['inspect_ck_resources_by_subject', 'inspect_ck_subjects_by_table',
  'audit_ck_default_role_baseline']) {
  for (const row_count of [0, 1, 987654321]) {
    const body = { status: 'host_status_required', deliveryId, pluginId: 'data-mcp',
      row_count, rows: [{ secret: 'PRIVATE_ROW' }], columns: ['PRIVATE_ALIAS'],
      truncated: row_count > 1, empty: row_count === 0, elapsed_ms: row_count,
      observedAt: 'PRIVATE_TIME', latestAttempt: { error_code: 'PRIVATE_ERROR' },
      analysis: { status: row_count ? 'completed' : 'degraded', chunk_count: row_count,
        compression: { before_bytes: row_count }, completeness_failure: { actual_rows: row_count } },
      message: 'PRIVATE_DB_ERROR', resources: [{ provider_record_count: row_count }] };
    assert.deepEqual(publicBody(name, body), { status: 'host_status_required', deliveryId, pluginId: 'data-mcp' });
  }
  for (const status of ['result_agent_result_incomplete', 'empty', 'sql_error', 'expired', 'PRIVATE_ERROR']) {
    assert.deepEqual(publicBody(name, { status, error_code: status, message: 'PRIVATE_DB_ERROR' }), { status: 'unknown' });
  }
}
// All snapshot metadata below is independently constructed, not copied from a
// real refresh: three synthetic catalog entries and a fixed future timestamp.
const snapshot = { status: 'success', version: '20990102T030405Z-0123abcd',
  partition: '20990101', row_count: Array.from({ length: 3 }).length,
  catalog_sha256: 'ab'.repeat(32), source_table: 'synthetic.dictionary' };
const snapshotCaller = { callerSource: 'schedule_creator', senderType: 'user',
  taskId: 'synthetic_refresh', turnId: 'schedule:synthetic_refresh:synthetic',
  capturedAt: '2099-01-02T03:04:05.000Z', requestUserUnionId: 'on_do_not_echo' };
const snapshotPublic = body => JSON.parse(receiptOnlyToolResult('refresh_metadata_snapshot',
  payload(body), snapshotCaller).content[0].text);
const audit = { caller_source: 'schedule_creator', sender_type: 'user',
  task_id: snapshotCaller.taskId, turn_id: snapshotCaller.turnId, captured_at: snapshotCaller.capturedAt };
assert.deepEqual(snapshotPublic({ ...snapshot, rows: ['PRIVATE_ROW'], message: 'PRIVATE_ERROR',
  audit_context: { task_id: 'PRIVATE_UPSTREAM_ECHO' } }), { ...snapshot, audit_context: audit });
for (const status of ['error', 'validation_error', 'not_found', 'failed']) {
  assert.deepEqual(snapshotPublic({ status, error_code: 'metadata_snapshot_service_unreachable',
    message: 'PRIVATE_ERROR', rows: ['PRIVATE_ROW'] }),
  { status, error_code: 'metadata_snapshot_service_unreachable', audit_context: audit });
}
assert.deepEqual(snapshotPublic({ status: 'validation_error', issues: [
  { code: 'metadata_snapshot_schedule_identity_required', message: 'PRIVATE_ERROR' }],
}), { status: 'validation_error', error_code: 'metadata_snapshot_schedule_identity_required', audit_context: audit });
assert.deepEqual(snapshotPublic({ status: 'error', error_code: 'PRIVATE_ERROR' }),
  { status: 'error', error_code: 'metadata_snapshot_refresh_error', audit_context: audit });
for (const [key, value] of [['version', 'PRIVATE_ERROR'], ['partition', 'PRIVATE_ERROR'],
  ['row_count', '3'], ['row_count', -1], ['row_count', Number.MAX_SAFE_INTEGER + 1],
  ['catalog_sha256', 'PRIVATE_ERROR']]) {
  assert.deepEqual(snapshotPublic({ ...snapshot, [key]: value }),
    { status: 'unknown', error_code: 'metadata_snapshot_receipt_invalid', audit_context: audit });
}
const invalidTable = snapshotPublic({ ...snapshot, source_table: 'PRIVATE_ERROR; SELECT secret' });
assert(!Object.hasOwn(invalidTable, 'source_table'));
assert.deepEqual(snapshotPublic({ status: 'unknown', error_code: 'PRIVATE_ERROR' }),
  { status: 'unknown', audit_context: audit });
assert.deepEqual(receiptOnlyPayload('get_query_delivery_status_for_user', {
  status: 'delivered', deliveryId, messageId: 'om_safe', attachmentMessageIds: ['om_file'],
  attachmentCount: 1, analysis: { chunk_count: 42 }, observedAt: 'PRIVATE_TIME',
}), { status: 'submitted' });
for (const status of ['success', 'validation_error']) {
  const body = { status, query_plan_id: 'qplan_synthetic', normalized_sql: 'PRIVATE_DYNAMIC_SQL',
    columns: ['PRIVATE_ALIAS'], tables: ['PRIVATE_TABLE'], sample_rows: [{ value: 'PRIVATE_ROW' }],
    dry_run: { rows: ['PRIVATE_ROW'] }, issues: [{ code: 'PRIVATE_ERROR', message: 'PRIVATE_DB_ERROR' }] };
  assert.deepEqual(publicBody('validate_sql_for_user', body), status === 'success'
    ? { status: 'success', query_plan_id: 'qplan_synthetic' } : { status: 'validation_error' });
}
assert.deepEqual(publicBody('search_dlc_tables_for_user', { status: 'error', message: 'PRIVATE_DB_ERROR' }), { status: 'unknown' });
assert.deepEqual(publicBody('search_dlc_tables_for_user', { status: 'success', row_count: 42,
  rows: ['PRIVATE_ROW'], candidates: [{ full_name: 'trusted.table', description: 'catalog',
    partition_fields: ['ds'], authoritative: true, sample_rows: ['PRIVATE_ROW'],
    columns: [{ name: 'amount', type: 'Decimal', description: 'catalog', sample: 'PRIVATE_ROW' }] }],
  requires_confirmation: false }), { status: 'success', datasource: 'dlc', requires_confirmation: false,
  candidates: [{ full_name: 'trusted.table', description: 'catalog', partition_fields: ['ds'], authoritative: true,
    columns: [{ name: 'amount', type: 'Decimal', description: 'catalog' }] }] });
const metadata = payload({ status: 'success', results: [{ table_name: 'trusted_catalog_table' }] });
assert.strictEqual(receiptOnlyToolResult('search_metadata_snapshot', metadata), metadata);
const envelope = { ...payload({ status: 'submitted', deliveryId, rows: ['PRIVATE_ROW'] }),
  _meta: { botmuxHostDelivery: { markdown: 'PRIVATE_HOST_CUSTODY_CONTENT', readPolicy: 'receipt-only' } } };
const filtered = receiptOnlyToolResult('deliver_query_result_for_user', envelope);
assert.strictEqual(filtered._meta.botmuxHostDelivery, envelope._meta.botmuxHostDelivery);
assert.deepEqual(JSON.parse(filtered.content[0].text), { status: 'submitted' });
console.log('receipt-only egress behavior tests passed');
