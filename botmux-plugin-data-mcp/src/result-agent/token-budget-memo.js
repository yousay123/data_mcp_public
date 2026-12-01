import { createHash } from 'node:crypto';

// This is the exact tokenizer request projection, not a model-generation cache.
// Changed messages, citations, tool schemas or thinking flags must be measured
// again. Only counts and digests live here, for one protected task/deadline.
export function tokenBudgetRequest(payload) {
  return JSON.stringify({ model:payload.model, messages:payload.messages,
    tools:payload.tools, chat_template_kwargs:payload.chat_template_kwargs,
    add_generation_prompt:true, return_token_strs:false });
}

export function createTokenBudgetMemo({ measure, ensureTime, maxEntries = 128 }) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error('result_agent_invalid_model_config');
  const entries = new Map();
  let hits = 0, misses = 0, evictions = 0;
  return {
    async measure(payload) {
      ensureTime();
      const body = tokenBudgetRequest(payload);
      const key = createHash('sha256').update(body).digest('hex');
      let entry = entries.get(key);
      if (entry) {
        hits++; entries.delete(key); entries.set(key,entry);
      } else {
        misses++;
        entry = Promise.resolve().then(() => { ensureTime(); return measure(body); }).then(value => {
          ensureTime();
          if (!Number.isSafeInteger(value?.inputTokens) || value.inputTokens < 0
            || !Number.isSafeInteger(value?.contextLimitTokens) || value.contextLimitTokens < 1) {
            throw new Error('result_agent_token_budget_unavailable');
          }
          return { inputTokens:value.inputTokens, contextLimitTokens:value.contextLimitTokens };
        });
        entries.set(key,entry);
        while (entries.size > maxEntries) { entries.delete(entries.keys().next().value); evictions++; }
      }
      try { const value = await entry; ensureTime(); return {...value}; }
      catch (error) { if (entries.get(key) === entry) entries.delete(key); throw error; }
    },
    audit() { return { tokenBudgetCacheHits:hits, tokenBudgetCacheMisses:misses, tokenBudgetCacheEvictions:evictions }; },
  };
}
