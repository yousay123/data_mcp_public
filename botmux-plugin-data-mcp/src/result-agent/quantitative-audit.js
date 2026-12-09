// Enums, counts and digests only: source text, model labels and error bodies never enter audit.
const statuses = new Set(['verified', 'partial', 'failed', 'not_applicable']);
const kinds = new Set(['candidate', 'narrative', 'fact', 'table', 'chart', 'model']);
const codes = new Set(['invalid_candidate', 'unbound_quantitative_text', 'missing_reference',
  'unsafe_narrative', 'presentation_capacity', 'unsupported_or_invalid_definition', 'chart_render_unavailable', 'no_deliverable_content', 'model_request_failed', 'model_request_timeout', 'overall_timeout', 'cancelled', 'parent_disconnected', 'inference_failed', 'verifier_failed', 'output_rejected', 'authentication_failed']);
export function safeNumericSourceAudit(value) {
  if (!Array.isArray(value?.kinds) || !Number.isSafeInteger(value.count) || value.count < 0
    || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)) return undefined;
  return { kinds: [...new Set(value.kinds.filter(kind => ['source', 'fact', 'table', 'chart'].includes(kind)))],
    count: value.count, hash: value.hash };
}
export function safeNumericDrafts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap(entry => {
    if (!entry || !['initial', 'repair', 'syntax', 'fallback', 'finalize'].includes(entry.stage)
      || !['json', 'fenced_json', 'markdown', 'invalid_json', 'unavailable'].includes(entry.format)
      || !['repair', ...statuses].includes(entry.status)) return [];
    const reasons = Array.isArray(entry.reasons) ? entry.reasons.slice(0, 16).flatMap(reason =>
      reason && kinds.has(reason.kind) && codes.has(reason.code) ? [{ kind: reason.kind, code: reason.code }] : []) : [];
    return [{ stage: entry.stage, format: entry.format, status: entry.status, reasons }];
  });
}
export function safeQuantitativeAudit(value) {
  if (!statuses.has(value?.numericStatus)) return {};
  const numericSourceAudit = safeNumericSourceAudit(value.numericSourceAudit);
  return { numericStatus: value.numericStatus,
    ...(numericSourceAudit ? { numericSourceAudit } : {}),
    ...Object.fromEntries(['numericFacts', 'numericTables', 'numericCharts', 'numericUnverifiedFiles', 'numericOmittedImages', 'numericOmittedCount', 'numericOmittedBeforeRepair', 'numericOmittedAfterRepair']
      .filter(key => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 50000).map(key => [key, value[key]])),
    ...Object.fromEntries([['numericContentRepairs',1],['numericSyntaxRepairs',1],['numericSyntaxRepairMs',3600000]].filter(([key,cap]) =>
      Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= cap).map(([key]) => [key,value[key]])),
    numericDrafts: safeNumericDrafts(value.numericDrafts),
    ...(['result_agent_model_request_failed', 'result_agent_model_request_timeout'].includes(value.numericModelFailure)
      ? { numericModelFailure: value.numericModelFailure } : {}) };
}
export function combineQuantitativeAudit(previous, next) {
  return safeQuantitativeAudit({ ...previous, ...next,
    numericStatus: next.numericStatus ?? previous.numericStatus,
    numericDrafts: [...safeNumericDrafts(previous.numericDrafts), ...safeNumericDrafts(next.numericDrafts)] });
}
