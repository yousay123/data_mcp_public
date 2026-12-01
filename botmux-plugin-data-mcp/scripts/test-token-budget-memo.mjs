import assert from 'node:assert/strict';
import { createTokenBudgetMemo } from '../src/result-agent/token-budget-memo.js';
import { analyzeChunks } from '../src/result-agent/chunk-analysis.js';
import { decodeModelRows } from '../src/result-agent/model-input.js';

let clock=0, calls=0;
const ensureTime=()=>{if(clock>=100)throw Error('result_agent_timeout');};
const payload={model:'unit',messages:[{role:'user',content:'unchanged'}],tools:[{type:'function',name:'a'}],chat_template_kwargs:{enable_thinking:false}};
const memo=createTokenBudgetMemo({ensureTime,measure:async()=>{calls++;return {inputTokens:12,contextLimitTokens:128};}});
const [a,b]=await Promise.all([memo.measure(payload),memo.measure(structuredClone(payload))]);
assert.equal(calls,1);assert.deepEqual(a,b);
a.inputTokens=999;assert.equal((await memo.measure(payload)).inputTokens,12);
for(const changed of [
  {...payload,model:'different'}, {...payload,messages:[{role:'user',content:'changed'}]},
  {...payload,tools:[{type:'function',name:'b'}]}, {...payload,chat_template_kwargs:{enable_thinking:true}},
]) await memo.measure(changed);
assert.equal(calls,5);
await memo.measure({...payload,max_tokens:256});assert.equal(calls,5,'generation output limit is not a tokenizer input');
clock=100;await assert.rejects(memo.measure(payload),/timeout/);assert.equal(calls,5,'cache hits do not reset deadlines');clock=0;
let failures=0;
const failing=createTokenBudgetMemo({ensureTime,measure:async()=>{failures++;if(failures===1)throw Error('offline');return {inputTokens:1,contextLimitTokens:128};}});
await assert.rejects(failing.measure(payload),/offline/);await failing.measure(payload);assert.equal(failures,2);
const other=createTokenBudgetMemo({ensureTime,measure:async()=>{calls++;return {inputTokens:2,contextLimitTokens:128};}});
await other.measure(payload);assert.equal(calls,6,'another task cannot reuse this task cache');
let boundedCalls=0;
const bounded=createTokenBudgetMemo({maxEntries:1,ensureTime,measure:async()=>{boundedCalls++;return {inputTokens:1,contextLimitTokens:128};}});
await bounded.measure(payload);await bounded.measure({...payload,model:'b'});await bounded.measure(payload);
assert.equal(boundedCalls,3);assert.equal(bounded.audit().tokenBudgetCacheEvictions,2);
let release;
const waiting=createTokenBudgetMemo({ensureTime,measure:()=>new Promise(resolve=>{release=resolve;})});
const pending=waiting.measure(payload);await Promise.resolve();clock=100;release({inputTokens:1,contextLimitTokens:128});
await assert.rejects(pending,/timeout/);clock=0;
for(const invalid of [{inputTokens:-1,contextLimitTokens:128},{inputTokens:1,contextLimitTokens:0}]){
  const bad=createTokenBudgetMemo({ensureTime,measure:async()=>invalid});
  await assert.rejects(bad.measure(payload),/token_budget_unavailable/);
}

// Real planner and execution request construction, no model or network calls.
let tokenizations=0;
const chunkMemo=createTokenBudgetMemo({ensureTime,measure:async body=>{
  tokenizations++;const p=JSON.parse(body),d=JSON.parse(p.messages.at(-1).content);
  return {inputTokens:decodeModelRows(d).length*100,contextLimitTokens:4096};
}});
const chunks=await analyzeChunks({envelope:{rows:Array.from({length:8},(_,n)=>({n}))},question:'unit coverage',model:'unit',
  config:{concurrency:2,targetTokens:250},measure:p=>chunkMemo.measure(p),
  call:async p=>{
    await chunkMemo.measure(p);
    const d=JSON.parse(p.messages.at(-1).content);
    return {message:{tool_calls:[{function:{name:'record_chunk_facts',arguments:JSON.stringify({chunk_id:d.chunk_id,summary:'',facts:[],uncertainties:[]})}}]},trace:{}};
  },narrative:()=>{},combine:(a,b)=>({...a,...b})});
assert.equal(chunks.audit.chunkCount,4);assert.equal(chunks.audit.chunkCoveredUnits,8);
assert.equal(tokenizations,chunks.audit.chunkPlanPreflights,'execution reuses the exact planning requests');
assert.equal(chunkMemo.audit().tokenBudgetCacheHits,chunks.audit.chunkCount);
console.log('token budget memo: exact binding, in-flight reuse, task isolation, failed/expired entries, bounds and real planner/execution reuse passed');
