import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createQuantitativeTaskRunner } from '../src/result-agent/quantitative-task.js';
import { combineQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
import { runNativeQuantitativeFallback } from '../src/result-agent/native-cli.js';
import { verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { userFailureMarkdown } from '../src/mcp/user-failure-delivery.js';
import { quantitativeTestPython } from './quantitative-test-python.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const root=mkdtempSync(join(tmpdir(),'single-numeric-outcomes-'));
// Small independent decimal/identifier fixture, not copied from any query.
const envelope={manifest:{columns:[{name:'key',type:'String'},{name:'amount',type:'Decimal(18,2)'}]},rows:[{key:'0009',amount:'1.25'},{key:'0011',amount:'2.50'}]};
const source=Buffer.from(JSON.stringify(envelope));
const runtimeConfig={value:k=>k==='DATA_MCP_RESULT_CLI_PYTHON'?quantitativeTestPython():undefined};
const combine=(a,b)=>({...a,...b,...combineQuantitativeAudit(a,b)});
const store=new ResultStore({pluginHome:root,secret:'S'.repeat(32)});
const identity={appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic'};
const modes=['pass','invalid','bad','request_failed','request_timeout','overall_timeout','cancelled','auth','generic','verifier_failed'];
async function scenario(mode,extra={}){
 let calls=0,recoveries=0;
 const config={deadlineMs:Date.now()+30000};
 const runner=createQuantitativeTaskRunner({taskOptions:{numericVerification:true,config,envelope,pluginHome:root,runtimeConfig,taskId:randomUUID(),validateNarrative:text=>assert(!text.includes('999'))},
  checkTime:()=>{if(extra.expire)throw new Error('result_agent_timeout');},combineAudit:combine,
  recoverTask:async options=>{recoveries++;return runNativeQuantitativeFallback(options);},
  runTask:async options=>{
   calls++;assert.equal(options.numericRepair,undefined,'no numeric rewrite protocol');
   const code={request_failed:'result_agent_model_request_failed',request_timeout:'result_agent_model_request_timeout',overall_timeout:'result_agent_timeout',cancelled:'result_agent_cli_stopped',auth:'result_agent_http_403',generic:'result_agent_claude_inference_failed',verifier_failed:'result_agent_numeric_verifier_failed'}[mode];
   if(code)throw Object.assign(new Error(code),{resultAgentAudit:extra.effects?{hostToolEffectsPossible:true}:{}});
   const candidate=mode==='invalid'?'{"markdown":':JSON.stringify({schema_version:1,markdown:mode==='bad'?'安全的摘要。错误数字999.99。{{fact:sum}}':'{{fact:sum}}',facts:{sum:{expression:{op:'sum',input:{op:'source'},column:'amount'}}}});
   try{return await verifyQuantitativeCandidate({candidate,envelope,source,files:[],outbound:root,taskId:options.taskId,python:quantitativeTestPython(),deadlineMs:config.deadlineMs,partial:true});}
   catch(error){error.resultAgentAudit={numericStatus:'failed',numericDrafts:error.numericDrafts};throw error;}
  }});
 let result,error;try{result=await runner({});}catch(issue){error=issue;}
 assert.equal(calls,1,'every candidate/error gets only one model invocation');
 const trace=result?.audit||error?.resultAgentAudit;
 store.audit(identity,randomUUID(),'',null,result?'result_agent_succeeded':'result_processing_failed',Date.now(),trace);
 const event=JSON.parse(readFileSync(store.auditPath,'utf8').trim().split('\n').at(-1));
 assert(event.numeric_verification.numericDrafts.length,'all final outcomes retain diagnostics');
 const reason={request_failed:'model_request_failed',request_timeout:'model_request_timeout',overall_timeout:'overall_timeout',cancelled:'cancelled',auth:'authentication_failed',generic:'inference_failed',verifier_failed:'verifier_failed'}[mode];
 if(reason){assert.equal(event.numeric_verification.numericDrafts[0].stage,'initial');assert.equal(event.numeric_verification.numericDrafts[0].format,'unavailable');assert(event.numeric_verification.numericDrafts[0].reasons.some(r=>r.code===reason),mode+' persists its exact fixed reason');}
 const recoverable=['request_failed','request_timeout'].includes(mode)&&!extra.effects&&!extra.expire;
 const delivered=['pass','bad','invalid'].includes(mode)||recoverable;
 assert.equal(!!result,delivered);
 assert.equal(recoveries,recoverable?1:0);
 if(delivered){assertQuantitativeSeal(result);assert(!result.markdown.includes('999'));
  if(mode==='pass'){assert.equal(result.audit.numericStatus,'verified');assert(result.markdown.includes('3.75'));}
  else if(mode==='bad'){assert(result.markdown.includes('安全的摘要'));assert(result.markdown.includes('3.75'));assert.equal(result.audit.numericStatus,'partial');}
  else {assert(result.markdown.includes('分析部分未能通过核验'));assert(result.markdown.includes('0009'));assert(result.markdown.includes('1.25'));}
 }else{assert(error);assert(userFailureMarkdown({error_code:error.message}).length);}
 if(mode==='bad')assert(event.numeric_verification.numericDrafts[0].reasons.some(r=>r.code==='unbound_quantitative_text'));
 if(mode==='invalid')assert(event.numeric_verification.numericDrafts[0].reasons.some(r=>r.code==='invalid_candidate'));
 assert(!JSON.stringify(event.numeric_verification).includes('999'));assert(!JSON.stringify(event).includes('amount'));
}
try{
 for(const mode of modes)await scenario(mode);
 await scenario('request_failed',{effects:true});await scenario('request_timeout',{expire:true});
 console.log('single-draft outcomes: valid/partial/invalid, model request failure/local timeout, total timeout/cancel/auth/generic/verifier failures, unknown effects and expiry; result + persisted audit and one model call passed');
}finally{rmSync(root,{recursive:true,force:true});}
