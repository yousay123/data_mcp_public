import { safeCompletenessFailure } from '../result-agent/result-requirements.js';
import { safeCompressionOutcome } from './planning-audit.js';

export function analysisOutcomeFor(audit = {}, errorCode) {
  const transferFailure=typeof errorCode==='string'&&(errorCode.startsWith('result_agent_transfer_')||errorCode==='result_agent_ipc_payload_too_large');
  return {
    status:errorCode?'degraded':'completed',
    completeness_failure:safeCompletenessFailure(audit.completenessFailure),
    compression:safeCompressionOutcome({mode:audit.contextCompressionStrategy,before_bytes:audit.contextCompressionBeforeBytes,after_bytes:audit.contextCompressionAfterBytes,before_tokens:audit.contextCompressionBeforeTokens,after_tokens:audit.contextCompressionAfterTokens,state_compactions:audit.contextStateCompactions}),
    strategy:['chunked','on_demand','direct'].includes(audit.executionStrategy)?audit.executionStrategy:'single',
    ...(Number.isSafeInteger(audit.chunkCount)?{chunk_count:audit.chunkCount,chunk_succeeded:audit.chunkSucceeded}:{}),
    ...(errorCode?{errorCode,reason:errorCode==='result_agent_external_tool_outcome_unknown'?'external_tool_outcome_unknown':transferFailure?'input_transfer':audit.tokenBudgetStatus==='interrupted'?'budget_interrupted':errorCode==='result_agent_result_incomplete'?'result_incomplete':errorCode==='result_agent_token_budget_unavailable'||audit.tokenBudgetStatus==='unavailable'?'budget_unavailable':(audit.chunkPlanningStatus==='failed'||errorCode==='result_agent_view_limit_exceeded')?'planning_limit':audit.providerErrorCategory||'unknown'}:{}),
    completeness:['passed','failed','not_requested'].includes(audit.completenessStatus)?audit.completenessStatus:'unknown',
    budget:transferFailure?'not_run':audit.tokenBudgetStatus==='interrupted'?'interrupted':audit.chunkPlanningStatus==='failed'?'blocked':errorCode==='result_agent_context_budget_exceeded'?'blocked':errorCode==='result_agent_token_budget_unavailable'||audit.tokenBudgetStatus==='unavailable'?'unavailable':audit.tokenBudgetStatus==='checked'?'passed':errorCode==='result_agent_result_incomplete'?'not_run':'not_configured',
  };
}
