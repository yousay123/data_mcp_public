// This checks the existing host-injected binding, not a model-supplied identity.
export function isBoundScheduleCaller(caller) {
  if (caller?.callerSource !== 'schedule_creator' || typeof caller.taskId !== 'string' || !caller.taskId) return false;
  const turn = typeof caller.turnId === 'string' ? /^schedule:([^:]+):(.+)$/.exec(caller.turnId) : null;
  return !!turn && turn[1] === caller.taskId;
}
