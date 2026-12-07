import { randomUUID } from 'node:crypto';

const modelFailures = new Set(['result_agent_model_request_failed', 'result_agent_model_request_timeout']);
/** One repair budget across ordinary execution and context fallback. Recovery
 * never runs a model, repeats a query or extends the original deadline. */
export function createQuantitativeTaskRunner({ runTask, recoverTask, taskOptions, checkTime, combineAudit }) {
  let repair, initialAudit;
  async function failedRepair(failed, options, attempted) {
    failed.resultAgentAudit = combineAudit(initialAudit || {}, failed.resultAgentAudit || {}, attempted);
    if (!recoverTask || !modelFailures.has(failed.message) || failed.resultAgentAudit.hostToolEffectsPossible) throw failed;
    try {
      checkTime();
      const result = await recoverTask({ ...options, taskId: randomUUID(), numericRepair: repair });
      result.audit = combineAudit(failed.resultAgentAudit, result.audit, false);
      result.audit.numericRepairFailure = failed.message;
      return result;
    } catch (recoveryFailure) {
      recoveryFailure.resultAgentAudit = combineAudit(failed.resultAgentAudit, recoveryFailure.resultAgentAudit || {}, false);
      throw recoveryFailure;
    }
  }
  return async extra => {
    const options = { ...taskOptions, ...extra, ...(repair ? { numericRepair: repair } : {}) };
    try { return await runTask(options); }
    catch (error) {
      if (!options.numericVerification) throw error;
      if (repair) return failedRepair(error, options, false);
      if (error.message !== 'result_agent_numeric_validation_failed' || error.resultAgentAudit?.hostToolEffectsPossible) throw error;
      initialAudit = error.resultAgentAudit || {};
      repair = { candidate: error.numericCandidate, codes: error.numericFeedback };
      let attempted = false;
      try {
        checkTime(); attempted = true;
        const result = await runTask({ ...options, taskId: randomUUID(), numericRepair: repair, deferCleanup: false });
        result.audit = combineAudit(initialAudit, result.audit);
        return result;
      } catch (failed) { return failedRepair(failed, options, attempted); }
    }
  };
}
