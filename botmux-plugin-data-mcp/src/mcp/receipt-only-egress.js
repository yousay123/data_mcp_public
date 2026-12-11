import { validationFailureReceipt } from './validation-diagnostics.js';

const CATALOG_TOOLS = new Set([
  'data_mcp_identity_probe', 'data_mcp_query_plan', 'search_metadata_snapshot',
]);
const SAFE_STATUSES = new Set([
  'submitted', 'pending', 'delivered', 'failed', 'unknown', 'host_status_required',
]);
const SUBMISSION_TOOLS = new Set([
  'run_query_for_user', 'deliver_query_result_for_user', 'continue_query_result_for_user',
  'get_query_delivery_status_for_user', 'inspect_registered_resources_for_user',
]);
// Refresh is a control operation, not a business-result delivery. Keep its
// bounded metadata and fixed diagnostics without opening the generic egress.
const SNAPSHOT_STATUSES = new Set(['success', 'error', 'validation_error', 'not_found', 'failed', 'unknown']);
const SNAPSHOT_ERROR_CODES = new Set([
  'missing_trusted_union_id', 'metadata_snapshot_schedule_identity_required',
  'metadata_snapshot_service_error', 'metadata_snapshot_service_unreachable',
  'metadata_snapshot_catalog_invalid', 'metadata_snapshot_dir_permissions',
  'metadata_snapshot_directory_unavailable', 'metadata_snapshot_empty',
  'metadata_snapshot_file_missing', 'metadata_snapshot_file_permissions',
  'metadata_snapshot_file_unavailable', 'metadata_snapshot_file_write_failed',
  'metadata_snapshot_hash_mismatch', 'metadata_snapshot_lock_unavailable',
  'metadata_snapshot_manifest_invalid', 'metadata_snapshot_missing',
  'metadata_snapshot_partition_invalid', 'metadata_snapshot_partition_mismatch',
  'metadata_snapshot_partition_stale', 'metadata_snapshot_pointer_write_failed',
  'metadata_snapshot_public_key_invalid', 'metadata_snapshot_publish_failed',
  'metadata_snapshot_refresh_in_progress', 'metadata_snapshot_required_field_missing',
  'metadata_snapshot_root_overlap', 'metadata_snapshot_row_count_mismatch',
  'metadata_snapshot_row_limit_exceeded', 'metadata_snapshot_schema_mismatch',
  'metadata_snapshot_schema_unsupported', 'metadata_snapshot_signature_invalid',
  'metadata_snapshot_signing_key_invalid', 'metadata_snapshot_signing_key_missing',
  'metadata_snapshot_source_mismatch', 'metadata_snapshot_source_query_failed',
  'metadata_snapshot_source_table_invalid', 'metadata_snapshot_source_table_missing',
  'metadata_snapshot_stale', 'metadata_snapshot_timestamp_invalid',
  'metadata_snapshot_unsafe_path', 'metadata_snapshot_unsupported_datasource',
  'metadata_snapshot_version_mismatch',
]);

function snapshotReceipt(body, caller) {
  const status = SNAPSHOT_STATUSES.has(body?.status) ? body.status : 'unknown';
  const receipt = { status };
  if (status === 'success') {
    const version = typeof body.version === 'string' && /^\d{8}T\d{6}Z-[a-f0-9]{8}$/.test(body.version);
    const partition = typeof body.partition === 'string' && /^\d{8}$/.test(body.partition);
    const count = Number.isSafeInteger(body.row_count) && body.row_count >= 0;
    const hash = typeof body.catalog_sha256 === 'string' && /^[a-f0-9]{64}$/.test(body.catalog_sha256);
    if (!(version && partition && count && hash)) {
      receipt.status = 'unknown';
      receipt.error_code = 'metadata_snapshot_receipt_invalid';
    } else {
      Object.assign(receipt, { version: body.version, partition: body.partition,
        row_count: body.row_count, catalog_sha256: body.catalog_sha256 });
      if (typeof body.source_table === 'string'
        && /^[A-Za-z_][A-Za-z0-9_]{0,127}\.[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(body.source_table)) {
        receipt.source_table = body.source_table;
      }
    }
  } else {
    const codes = [body?.error_code,
      ...(Array.isArray(body?.issues) ? body.issues.map(issue => issue?.code) : [])]
      .filter(code => SNAPSHOT_ERROR_CODES.has(code));
    if (codes.length) receipt.error_code = codes[0];
    else if (status !== 'unknown') receipt.error_code = 'metadata_snapshot_refresh_error';
  }
  // Provenance comes from the Gateway context, never an upstream body echo.
  if (caller) {
    const audit = {};
    if (['schedule_creator', 'user_message'].includes(caller.callerSource)) audit.caller_source = caller.callerSource;
    if (['user', 'bot', 'system'].includes(caller.senderType)) audit.sender_type = caller.senderType;
    for (const [target, source] of [['task_id', 'taskId'], ['turn_id', 'turnId']]) {
      if (typeof caller[source] === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(caller[source])) audit[target] = caller[source];
    }
    if (typeof caller.capturedAt === 'string'
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(caller.capturedAt)) audit.captured_at = caller.capturedAt;
    if (Object.keys(audit).length) receipt.audit_context = audit;
  }
  return receipt;
}

function catalogFields(value, fields) {
  return Object.fromEntries(fields.flatMap(key => typeof value?.[key] === 'string'
    ? [[key, value[key]]] : []));
}

function dlcCatalog(body) {
  return {
    status: 'success', datasource: 'dlc',
    candidates: (Array.isArray(body.candidates) ? body.candidates : []).map(table => ({
      ...catalogFields(table, ['full_name', 'description']),
      partition_fields: (Array.isArray(table?.partition_fields) ? table.partition_fields : [])
        .filter(value => typeof value === 'string'),
      columns: (Array.isArray(table?.columns) ? table.columns : []).map(column =>
        catalogFields(column, ['name', 'type', 'description'])),
      authoritative: table?.authoritative === true,
    })),
    requires_confirmation: body.requires_confirmation === true,
  };
}

export function receiptOnlyEnabled(modelMode, caller, policy = '') {
  return modelMode === 'dual' && (policy === 'receipt-only'
    || (!policy && Array.isArray(caller?.hostCapabilities)
      && caller.hostCapabilities.includes('result_delivery_receipt_only_v1')));
}

export function receiptOnlyPayload(name, body, caller) {
  if (name === 'refresh_metadata_snapshot') return snapshotReceipt(body, caller);
  if (SUBMISSION_TOOLS.has(name)) return { status: 'submitted' };
  if (name === 'validate_sql_for_user') {
    return body?.status === 'success' && typeof body.query_plan_id === 'string'
      ? { status: 'success', query_plan_id: body.query_plan_id }
      : validationFailureReceipt(body);
  }
  const result = { status: SAFE_STATUSES.has(body?.status) ? body.status : 'unknown' };
  if (/^data-(?:result(?:-error)?|followup)-[a-f0-9-]{36}$/.test(body?.deliveryId ?? '')) {
    result.deliveryId = body.deliveryId;
  }
  if (body?.status === 'host_status_required') result.pluginId = body.pluginId;
  if (/^om_[A-Za-z0-9_-]{1,200}$/.test(body?.messageId ?? '')) result.messageId = body.messageId;
  if (Array.isArray(body?.attachmentMessageIds)) {
    const references = body.attachmentMessageIds.filter(value => /^om_[A-Za-z0-9_-]{1,200}$/.test(value));
    if (references.length) result.attachmentMessageIds = references;
  }
  return result;
}

export function receiptOnlyToolResult(name, result, caller) {
  if (CATALOG_TOOLS.has(name)) return result;
  let body;
  try { body = JSON.parse(result?.content?.[0]?.text); } catch { body = {}; }
  if (name === 'search_dlc_tables_for_user' && body?.status === 'success') {
    return { content: [{ type: 'text', text: JSON.stringify(dlcCatalog(body)) }] };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(receiptOnlyPayload(name, body, caller)) }],
    ...(result?._meta?.botmuxHostDelivery ? { _meta: { botmuxHostDelivery: result._meta.botmuxHostDelivery } } : {}),
  };
}
