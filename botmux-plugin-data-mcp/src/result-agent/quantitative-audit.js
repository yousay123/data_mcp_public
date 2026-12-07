// Fixed enums only: model-written ids, labels and error bodies never enter audit.
const statuses = new Set(['verified', 'partial', 'failed', 'not_applicable']);
const kinds = new Set(['candidate', 'narrative', 'fact', 'table', 'chart']);
const codes = new Set(['invalid_candidate', 'unbound_quantitative_text', 'missing_reference',
  'unsupported_or_invalid_definition', 'chart_render_unavailable', 'no_deliverable_content']);
export function safeNumericDrafts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap(entry => {
    if (!entry || !['initial', 'repair', 'fallback'].includes(entry.stage)
      || !['json', 'fenced_json', 'markdown', 'invalid_json'].includes(entry.format)
      || !['repair', ...statuses].includes(entry.status)) return [];
    const reasons = Array.isArray(entry.reasons) ? entry.reasons.slice(0, 16).flatMap(reason =>
      reason && kinds.has(reason.kind) && codes.has(reason.code) ? [{ kind: reason.kind, code: reason.code }] : []) : [];
    return [{ stage: entry.stage, format: entry.format, status: entry.status, reasons }];
  });
}
export function safeQuantitativeAudit(value) {
  if (!statuses.has(value?.numericStatus)) return {};
  return { numericStatus: value.numericStatus,
    ...Object.fromEntries(['numericFacts', 'numericTables', 'numericCharts', 'numericUnverifiedFiles']
      .filter(key => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 50000).map(key => [key, value[key]])),
    numericDrafts: safeNumericDrafts(value.numericDrafts),
    ...(['result_agent_model_request_failed', 'result_agent_model_request_timeout'].includes(value.numericRepairFailure)
      ? { numericRepairFailure: value.numericRepairFailure } : {}) };
}
export function combineQuantitativeAudit(previous, next) {
  return safeQuantitativeAudit({ ...previous, ...next,
    numericStatus: next.numericStatus ?? previous.numericStatus,
    numericDrafts: [...safeNumericDrafts(previous.numericDrafts), ...safeNumericDrafts(next.numericDrafts)] });
}
