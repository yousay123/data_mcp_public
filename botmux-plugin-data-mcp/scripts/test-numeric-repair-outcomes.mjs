import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createQuantitativeTaskRunner } from '../src/result-agent/verification-repair.js';
import { combineQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
import { runNativeQuantitativeFallback } from '../src/result-agent/native-cli.js';
import { verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { userFailureMarkdown } from '../src/mcp/user-failure-delivery.js';
import { quantitativeTestPython } from './quantitative-test-python.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const root = mkdtempSync(join(tmpdir(), 'numeric-repair-outcomes-'));
// Independent tiny decimal/string fixture; no business query or real caller.
const envelope = { manifest: { columns: ['key', 'amount'] }, rows: [{key:'0009',amount:'1.25'}, {key:'0011',amount:'2.50'}] };
const source = Buffer.from(JSON.stringify(envelope));
const candidate = mode => mode === 'invalid' ? '{"markdown":' : JSON.stringify({schema_version:1,
 markdown: mode === 'bad' ? '口径需要确认。错误数字999。{{fact:sum}}' : '{{fact:sum}}',
 facts:{sum:{expression:{op:'sum',column:'amount',input:{op:'source'}}}}});
const runtimeConfig = {value:key=>key === 'DATA_MCP_RESULT_CLI_PYTHON' ? quantitativeTestPython() : undefined};
const combine = (a,b) => ({...a,...b,...combineQuantitativeAudit(a,b)});
const store = new ResultStore({pluginHome:root,secret:'S'.repeat(32)});
const identity = {appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic'};
const ends = ['pass','bad','request_failed','request_timeout','overall_timeout','cancelled'];
async function scenario(first, ending, extra={}) {
 let calls=0,recoveries=0,late=false;
 const options={numericVerification:true,config:{deadlineMs:Date.now()+30000},envelope,pluginHome:root,runtimeConfig,
  taskId:randomUUID(),validateNarrative:text=>assert(!text.includes('999'))};
 const runner=createQuantitativeTaskRunner({taskOptions:options,checkTime:()=>{if(late)throw new Error('result_agent_timeout');},combineAudit:combine,
  recoverTask:async opts=>{recoveries++;return runNativeQuantitativeFallback(opts);},
  runTask:async opts=>{
   calls++;
   if(calls===2&&!['pass','bad'].includes(ending)) {
    late=extra.expire===true;
    const code={request_failed:'result_agent_model_request_failed',request_timeout:'result_agent_model_request_timeout',
     overall_timeout:'result_agent_timeout',cancelled:'result_agent_cli_stopped',generic:'result_agent_claude_inference_failed'}[ending];
    throw Object.assign(new Error(code),{resultAgentAudit:extra.effects?{hostToolEffectsPossible:true}:{}});
   }
   try {
    const result=await verifyQuantitativeCandidate({candidate:candidate(calls===1?first:ending==='bad'?'invalid':'pass'),envelope,source,
     files:[],outbound:root,taskId:opts.taskId,python:quantitativeTestPython(),deadlineMs:opts.config.deadlineMs,
     partial:!!opts.numericRepair,draftStage:opts.numericRepair?'repair':'initial'});
    return result;
   } catch(error) {error.resultAgentAudit={numericStatus:'failed',numericDrafts:error.numericDrafts};throw error;}
  }});
 let value,failure;
 try {value=await runner({});} catch(error) {failure=error;}
 const trace=value?.audit||failure?.resultAgentAudit||{};
 store.audit(identity,randomUUID(),'',null,value?'result_agent_succeeded':'result_processing_failed',Date.now(),trace);
 const event=JSON.parse(readFileSync(store.auditPath,'utf8').trim().split('\n').at(-1));
 assert(event.numeric_verification?.numericDrafts.length,'persist original diagnostic on EVERY repair outcome');
 if(first==='pass') {assert(value);assert.equal(calls,1);assert.equal(recoveries,0);assert.equal(value.quantitativeSeal.status,'verified');}
 else {
  assert.equal(calls,2);assert.equal(event.numeric_verification.numericDrafts[0].stage,'initial');
  assert(event.numeric_verification.numericDrafts[0].reasons.length);
  if(['overall_timeout','cancelled','generic'].includes(ending)||extra.effects||extra.expire) {
   assert(failure);assert.equal(recoveries,0);assert(userFailureMarkdown({error_code:failure.message}).length);
  } else {
   assert(value);assertQuantitativeSeal(value);assert(!value.markdown.includes('999'));
   assert(value.markdown.includes(ending==='bad'||first==='invalid'&&ending!=='pass'?'1.25':'3.75'));
   assert.equal(recoveries,['request_failed','request_timeout'].includes(ending)?1:0);
   if(recoveries)assert.equal(event.numeric_verification.numericRepairFailure,failure?.message||'result_agent_model_'+ending);
  }
 }
 assert(!JSON.stringify(event.numeric_verification).includes('999'));assert(!JSON.stringify(event).includes('amount'));
}
try {
 for(const first of ['pass','bad','invalid'])for(const ending of ends)await scenario(first,ending);
 await scenario('bad','generic');
 await scenario('bad','request_failed',{effects:true});
 await scenario('invalid','request_timeout',{expire:true});
 let contextCalls=0,contextRecovery=0;
 const contextOptions={numericVerification:true,config:{deadlineMs:Date.now()+30000},envelope,pluginHome:root,runtimeConfig,
  taskId:randomUUID(),validateNarrative:text=>assert(!text.includes('999'))};
 const contextRunner=createQuantitativeTaskRunner({taskOptions:contextOptions,checkTime:()=>{},combineAudit:combine,
  recoverTask:async opts=>{contextRecovery++;return runNativeQuantitativeFallback(opts);},runTask:async()=>{
   contextCalls++;
   if(contextCalls===1)throw Object.assign(new Error('result_agent_numeric_validation_failed'),{numericCandidate:candidate('invalid'),numericFeedback:[],
    resultAgentAudit:{numericStatus:'failed',numericDrafts:[{stage:'initial',format:'invalid_json',status:'repair',reasons:[{kind:'candidate',code:'invalid_candidate'}]}]}});
   throw new Error(contextCalls===2?'result_agent_context_budget_exceeded':'result_agent_model_request_failed');
  }});
 await assert.rejects(contextRunner({}),/context_budget_exceeded/);
 const afterContext=await contextRunner({contextEvidence:{}});
 assert.equal(contextCalls,3);assert.equal(contextRecovery,1);assertQuantitativeSeal(afterContext);
 assert(afterContext.audit.numericDrafts[0].reasons.some(r=>r.code==='invalid_candidate'));
 console.log('numeric repair outcomes: 18 crossed cases + generic failure, uncertain effect and expiry; visible result/failure, original persisted audit, one repair and no model recovery passed');
} finally {rmSync(root,{recursive:true,force:true});}
