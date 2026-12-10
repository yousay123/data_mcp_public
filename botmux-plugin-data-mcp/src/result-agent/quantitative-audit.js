// Enums, counts and digests only: source text, model labels and error bodies never enter audit.
const statuses = new Set(['verified', 'partial', 'failed', 'not_applicable']);
const kinds = new Set(['candidate', 'narrative', 'model']);
const codes = new Set(['unbound_quantitative_text', 'execution_evidence_incomplete', 'no_deliverable_content', 'model_request_failed', 'model_request_timeout', 'overall_timeout', 'cancelled', 'parent_disconnected', 'inference_failed', 'verifier_failed', 'output_rejected', 'authentication_failed']);
const fileEvidenceSkipReasons = new Set(['failed_command', 'unfinished_command', 'unfinished_edit', 'unknown_edit_target', 'snapshot_unavailable', 'snapshot_incomplete', 'evidence_capacity']);
export function safeFileEvidenceSkipReasons(value) {
  return Array.isArray(value) ? [...new Set(value.filter(code => fileEvidenceSkipReasons.has(code)))].sort().slice(0, fileEvidenceSkipReasons.size) : [];
}
export function safeNumericOmittedTypes(value) {
  return Object.fromEntries(['amount', 'percentage', 'count', 'other'].map(kind => [kind,
    Number.isSafeInteger(value?.[kind]) && value[kind] >= 0 && value[kind] <= 50000 ? value[kind] : 0]));
}
export function safeNumericSourceAudit(value) {
  if (!Array.isArray(value?.kinds) || !Number.isSafeInteger(value.count) || value.count < 0
    || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)) return undefined;
  return { kinds: [...new Set(value.kinds.filter(kind => ['source', 'execution'].includes(kind)))],
    count: value.count, hash: value.hash };
}
export function safeNumericDrafts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap(entry => {
    if (!entry || !['initial', 'fallback', 'finalize'].includes(entry.stage)
      || !['markdown', 'unavailable'].includes(entry.format)
      || !statuses.has(entry.status)) return [];
    const reasons = Array.isArray(entry.reasons) ? entry.reasons.flatMap(reason => {
      if (!reason || !kinds.has(reason.kind) || !codes.has(reason.code)) return [];
      return [{ kind: reason.kind, code: reason.code }];
    }) : [];
    // Preserve the full safe count when another boundary projects an already
    // truncated draft; detailed reasons remain bounded independently.
    const reasonCount = Math.min(50000, Math.max(reasons.length,
      Number.isSafeInteger(entry.reasonCount) && entry.reasonCount >= 0 && entry.reasonCount <= 50000 ? entry.reasonCount : 0));
    return [{ stage: entry.stage, format: entry.format, status: entry.status, reasonCount, reasons: reasons.slice(0, 64) }];
  });
}
export function safeQuantitativeAudit(value) {
  if (!statuses.has(value?.numericStatus)) return {};
  const numericSourceAudit = safeNumericSourceAudit(value.numericSourceAudit);
  return { numericStatus: value.numericStatus,
    ...(typeof value.numericDiagnosticId === 'string' && /^[a-f0-9]{32}$/.test(value.numericDiagnosticId) ? {numericDiagnosticId:value.numericDiagnosticId} : {}),
    numericOmittedTypes: safeNumericOmittedTypes(value.numericOmittedTypes),
    numericFileEvidenceSkipReasons: safeFileEvidenceSkipReasons(value.numericFileEvidenceSkipReasons),
    ...(numericSourceAudit ? { numericSourceAudit } : {}),
    ...Object.fromEntries(['numericExecutionCommands', 'numericExecutionFiles', 'numericOmittedCount']
      .filter(key => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 50000).map(key => [key, value[key]])),
    numericDrafts: safeNumericDrafts(value.numericDrafts),
    ...(['result_agent_model_request_failed', 'result_agent_model_request_timeout'].includes(value.numericModelFailure)
      ? { numericModelFailure: value.numericModelFailure } : {}) };
}
export function combineQuantitativeAudit(previous, next) {
  return safeQuantitativeAudit({ ...previous, ...next,
    numericStatus: next.numericStatus ?? previous.numericStatus,
    numericDrafts: [...safeNumericDrafts(previous.numericDrafts), ...safeNumericDrafts(next.numericDrafts)] });
}
