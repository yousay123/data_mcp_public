// Preserve transport and audit headroom inside the explicit host tool timeout.
export const RESULT_TOOL_TIMEOUT_MS = 1_200_000;
export const RESULT_PREPARATION_BUDGET_MS = RESULT_TOOL_TIMEOUT_MS - 60_000;
export const RESULT_WORKER_TIMEOUT_MS = RESULT_PREPARATION_BUDGET_MS - 30_000;
export const DEFAULT_MODEL_REQUEST_TIMEOUT_MS = 300_000;
