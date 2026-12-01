import { createHash } from 'node:crypto';
const response = (success, text) => ({ success, contentItems: [{ type: 'inputText', text }] });
export function createNativeHostTools({ execute, binding, check, deadlineMs, observe, prepare, onUncertain }) {
  const ended = new AbortController();
  const calls = new Map(); let queue = Promise.resolve(), uncertain = false, effects = false, count = 0, active = 0;
  const error = () => response(false, 'protected_tool_outcome_unknown: stop; do not repeat the write');
  const markUncertain = () => {
    if (uncertain) return;
    uncertain = true;
    onUncertain?.();
  };
  return {
    async handle(params) {
      const current = binding();
      if (!current.threadId || !current.turnId || params.threadId !== current.threadId || params.turnId !== current.turnId
        || params.tool !== 'lark_cli' || typeof params.callId !== 'string' || !params.callId || params.callId.length > 200) {
        return response(false, 'protected_tool_call_binding_invalid');
      }
      let invocation; try { invocation = typeof params.arguments === 'string' ? JSON.parse(params.arguments) : params.arguments; } catch {}
      if (!invocation || Object.keys(invocation).some(key => key !== 'args') || !Array.isArray(invocation.args)
        || !invocation.args.length || invocation.args.length > 256 || invocation.args.some(a => typeof a === 'string' ? a.includes('\0') : !a || typeof a !== 'object' || typeof a.file !== 'string' || Object.keys(a).some(k => !['file','prefix'].includes(k)) || a.prefix !== undefined && a.prefix !== '@')
        || Buffer.byteLength(JSON.stringify(invocation)) > 8 * 1024 * 1024) return response(false, 'protected_tool_arguments_invalid');
      const digest = createHash('sha256').update(JSON.stringify(invocation)).digest('hex');
      const prior = calls.get(params.callId);
      if (prior) return prior.digest === digest ? prior.result : response(false, 'protected_tool_call_conflict');
      if (calls.size >= 128) return response(false, 'protected_tool_call_limit');
      const result = queue.then(async () => {
        if (uncertain || ended.signal.aborted) return error();
        let dispatched = false;
        try {
          check();
          const prepared = prepare ? await prepare(invocation.args) : { args: invocation.args };
          check(); count++; active++; dispatched = true;
          const result = await execute({ ...prepared, deadlineMs });
          check();
          if (Date.now() >= deadlineMs) throw new Error('protected_tool_outcome_unknown');
          effects ||= result.effectsPossible === true;
          if (result.effectsPossible === true && result.exitCode !== 0) markUncertain();
          observe?.(result);
          return response(result.exitCode === 0, JSON.stringify(result));
        } catch {
          if (!dispatched) return response(false, 'protected_tool_preparation_failed');
          markUncertain(); effects = true; return error();
        } finally { if (dispatched) active = Math.max(0, active - 1); }
      });
      calls.set(params.callId, { digest, result }); queue = result.then(() => undefined);
      return await result;
    },
    async finish() {
      let timer, abort;
      try {
        const deadline = new Promise((_, reject) => {
          abort = () => reject(new Error('result_agent_external_tool_outcome_unknown'));
          ended.signal.addEventListener('abort', abort, { once: true });
          timer = setTimeout(abort, Math.max(1, deadlineMs - Date.now()));
          if (ended.signal.aborted || Date.now() >= deadlineMs) abort();
        });
        await Promise.race([queue, deadline]);
        if (uncertain) throw new Error('result_agent_external_tool_outcome_unknown');
      } finally { clearTimeout(timer); ended.signal.removeEventListener('abort', abort); }
    },
    cancel() { if (active) uncertain = true; ended.abort(); },
    audit() { return { hostToolCallCount: count, hostToolEffectsPossible: effects || uncertain || active > 0 }; },
  };
}
