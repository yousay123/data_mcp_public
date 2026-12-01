// Preparation ends before host send. An uncertain external write must not
// look like a request to retry only message delivery.
export function followupProcessingFailure(errorCode) {
  const code = errorCode === 'result_agent_external_tool_outcome_unknown'
    ? errorCode : 'delivery_failed';
  return { status: code, error_code: code, message: code,
    stage: 'result_processing', delivery_attempted: false };
}
