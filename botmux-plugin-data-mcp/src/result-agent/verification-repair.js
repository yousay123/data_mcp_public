import { randomUUID } from 'node:crypto';

/** One repair budget across ordinary execution and context fallback. The caller
 * retains its original absolute deadline and effect authority. */
export function createQuantitativeTaskRunner({ runTask, taskOptions, checkTime, combineAudit }) {
  let repair;
  return async extra => {
    const options = { ...taskOptions, ...extra, ...(repair ? { numericRepair: repair } : {}) };
    try { return await runTask(options); }
    catch (error) {
      if (!options.numericVerification || repair || error.message !== 'result_agent_numeric_validation_failed'
        || error.resultAgentAudit?.hostToolEffectsPossible) throw error;
      checkTime();
      repair = { candidate: error.numericCandidate, codes: error.numericFeedback };
      try {
        const result = await runTask({ ...options, taskId: randomUUID(), numericRepair: repair, deferCleanup: false });
        result.audit = combineAudit(error.resultAgentAudit || {}, result.audit);
        return result;
      } catch (failed) {
        failed.resultAgentAudit = combineAudit(error.resultAgentAudit || {}, failed.resultAgentAudit || {});
        throw failed;
      }
    }
  };
}
