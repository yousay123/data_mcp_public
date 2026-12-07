import { randomUUID } from 'node:crypto';

const modelFailures = new Set(['result_agent_model_request_failed', 'result_agent_model_request_timeout']);
/** A single model draft. Numeric validation is partial on the first pass;
 * only explicit inference transport failures may use program-only recovery. */
export function createQuantitativeTaskRunner({ runTask, recoverTask, taskOptions, checkTime, combineAudit }) {
  return async extra => {
    const options = { ...taskOptions, ...extra };
    try { return await runTask(options); }
    catch (error) {
      if (!options.numericVerification) throw error;
      const audit = error.resultAgentAudit || {};
      error.resultAgentAudit = { ...audit, numericStatus: audit.numericStatus || 'failed' };
      if (!audit.numericDrafts?.length) {
        const code = ({result_agent_model_request_failed:'model_request_failed', result_agent_model_request_timeout:'model_request_timeout',
          result_agent_http_401:'authentication_failed', result_agent_http_403:'authentication_failed',
          result_agent_timeout:'overall_timeout', result_agent_cli_stopped:'cancelled', result_agent_parent_disconnected:'parent_disconnected',
          result_agent_claude_inference_failed:'inference_failed', result_agent_cli_turn_failed:'inference_failed',
          result_agent_numeric_verifier_failed:'verifier_failed'})[error.message] || 'output_rejected';
        error.resultAgentAudit.numericDrafts = [{ stage: 'initial', format: 'unavailable', status: 'failed', reasons: [{ kind: 'model', code }] }];
      }
      if (!recoverTask || !modelFailures.has(error.message) || audit.hostToolEffectsPossible) throw error;
      try {
        checkTime();
        const result = await recoverTask({ ...options, taskId: randomUUID(), numericRecovery: { candidate: '' } });
        result.audit = combineAudit(error.resultAgentAudit, result.audit, false);
        result.audit.numericModelFailure = error.message;
        return result;
      } catch (failed) {
        failed.resultAgentAudit = combineAudit(error.resultAgentAudit, failed.resultAgentAudit || {}, false);
        throw failed;
      }
    }
  };
}
