import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { parseQuantitativeJson, syntaxRepairPayload } from '../src/result-agent/json-syntax.js';
import { safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
import { postModelAttempt } from '../src/result-agent/runtime.js';
import { quantitativeTestPython } from './quantitative-test-python.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const root=mkdtempSync(join(tmpdir(),'numeric-syntax-'));
const envelope={manifest:{columns:[{name:'a',type:'Decimal(18,2)'}]},rows:[{a:'1.25'},{a:'2.50'}]};
const candidate=JSON.stringify({schema_version:1,markdown:'总数 {{fact:s}}。',facts:{s:{expression:{op:'sum',input:{op:'source'},column:'a'}}}});
const broken=candidate+'}';
const args=()=>({candidate:broken,envelope,source:Buffer.from(JSON.stringify(envelope)),files:[],outbound:root,
  taskId:randomUUID(),python:quantitativeTestPython(),deadlineMs:Date.now()+30000,partial:true});
let mode='hang';
const server=createServer((req,res)=>{req.resume();req.on('end',()=>{
 if(mode==='auth'||mode==='forbidden'){res.writeHead(mode==='auth'?401:403);res.flushHeaders();return;}
 if(mode==='success'){res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:candidate},finish_reason:'stop'}]}));}
});});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const transport=extra=>postModelAttempt({endpoint:new URL(`http://127.0.0.1:${server.address().port}`),
 requestTimeoutMs:35,deadlineMs:Date.now()+2000,failOnHttpHeaders:true,...extra},'{}',{value:()=>undefined});
try {
 const decoded=parseQuantitativeJson(broken);assert.equal(decoded.format,'invalid_json');
 assert(decoded.offset===null || Number.isSafeInteger(decoded.offset) && decoded.offset>=0 && decoded.offset<=broken.length);
 assert.equal(parseQuantitativeJson('{fact:x}').format,'markdown');
 assert.notEqual(parseQuantitativeJson('{"note":"at position 1","bad":x}').offset,1,'source text cannot impersonate a parser offset');
 const payload=syntaxRepairPayload('synthetic',{candidate:broken,offset:decoded.offset});
 assert.equal(payload.tools,undefined);assert.deepEqual(JSON.parse(payload.messages.at(-1).content),{candidate:broken,offset:decoded.offset});
 let calls=0;
 const repairSyntax=async info=>{calls++;assert.equal(info.candidate,broken);assert.equal(info.offset,decoded.offset);return candidate;};
 const valid=await verifyQuantitativeCandidate({...args(),candidate,repairSyntax});
 assert.equal(calls,0);assertQuantitativeSeal(valid);
 const badNumber=await verifyQuantitativeCandidate({...args(),candidate:JSON.stringify({schema_version:1,markdown:'数字999.99。'}),repairSyntax});
 assert.equal(calls,0);assert(!badNumber.markdown.includes('（未核验）'));assert.equal(badNumber.audit.numericOmittedCount,1);
 const budget={used:false};
 const corrected=await verifyQuantitativeCandidate({...args(),repairSyntax,syntaxRepairBudget:budget});
 assert.equal(calls,1);assert.equal(corrected.audit.numericStatus,'verified');assert.equal(corrected.audit.numericSyntaxRepairs,1);
 assert(corrected.markdown.includes('3.75'));assertQuantitativeSeal(corrected);
 assert.deepEqual(corrected.audit.numericDrafts.map(d=>[d.stage,d.format,d.status]),[['initial','invalid_json','repair'],['syntax','json','verified']]);
 const second=await verifyQuantitativeCandidate({...args(),repairSyntax,syntaxRepairBudget:budget});
 assert.equal(calls,1);assert(second.markdown.includes('1.25'));assert.equal(second.audit.numericSyntaxRepairs,undefined);
 for(const outcome of ['broken','result_agent_model_request_failed','result_agent_model_request_timeout']){
  let tries=0;
  const result=await verifyQuantitativeCandidate({...args(),repairSyntax:async()=>{tries++;if(outcome==='broken')return broken;throw new Error(outcome);}});
  assert.equal(tries,1);assert.equal(result.audit.numericSyntaxRepairs,1);assert(result.markdown.includes('1.25'));
  assert.equal(result.audit.numericDrafts[0].reasons[0].code,'invalid_candidate');assertQuantitativeSeal(result);
 }
 for(const failure of ['result_agent_http_401','result_agent_http_403','result_agent_timeout','result_agent_cli_stopped','result_agent_parent_disconnected','unknown_failure']){
  await assert.rejects(verifyQuantitativeCandidate({...args(),repairSyntax:async()=>{throw new Error(failure);}}),error=>{
   assert.equal(error.message,failure);assert.equal(error.numericSyntaxAudit.numericSyntaxRepairs,1);
   assert.equal(error.numericSyntaxAudit.numericDrafts[0].reasons[0].code,'invalid_candidate');return true;
  });
 }
 for(mode of ['auth','forbidden'])await assert.rejects(transport(),new RegExp(mode==='auth'?'http_401':'http_403'));
 mode='hang';
 const originalNow=Date.now;const frozen=Date.now();Date.now=()=>frozen;
 try {
  await assert.rejects(transport(),/result_agent_model_request_timeout/);
  await assert.rejects(verifyQuantitativeCandidate({...args(),deadlineMs:frozen+30,repairSyntax:async()=>{
   await transport({deadlineMs:frozen+30,requestTimeoutMs:1000});return candidate;
  }}),error=>{assert.equal(error.message,'result_agent_timeout');return true;});
 }finally{Date.now=originalNow;}
 const controller=new AbortController();
 const cancelled=verifyQuantitativeCandidate({...args(),signal:controller.signal,repairSyntax:async ({signal})=>{
  setTimeout(()=>controller.abort(),15);await transport({signal,requestTimeoutMs:1000});return candidate;
 }});
 await assert.rejects(cancelled,/cli_stopped|timeout/);
 const lateController=new AbortController();
 await assert.rejects(verifyQuantitativeCandidate({...args(),signal:lateController.signal,repairSyntax:async()=>{
  lateController.abort();return candidate;
 }}),/cli_stopped|timeout/);
 await assert.rejects(verifyQuantitativeCandidate({...args(),python:join(root,'missing-python'),repairSyntax:async()=>candidate}),error=>{
  assert.equal(error.message,'result_agent_numeric_verifier_failed');
  assert.equal(error.numericSyntaxAudit.numericDrafts[0].reasons[0].code,'invalid_candidate');
  assert.equal(error.numericSyntaxAudit.numericDrafts.at(-1).reasons[0].code,'verifier_failed');return true;
 });
 const image=join(root,'custom.png');
 execFileSync(quantitativeTestPython(),['-c','from PIL import Image;import sys;Image.new("RGB",(2,2),"white").save(sys.argv[1])',image]);
 const withChart=JSON.stringify({schema_version:1,markdown:'{{chart:c}}',charts:{c:{expression:{op:'source'},x:'a',series:[{column:'a',kind:'line'}]}}});
 await assert.rejects(verifyQuantitativeCandidate({...args(),files:[{path:image,filename:'custom.png',type:'chart'}],repairSyntax:async()=>{
  writeFileSync(image,'changed during syntax repair');return withChart;
 }}),/numeric_artifact_changed/);
 assert(!readdirSync(root).some(name=>name.startsWith('result-agent-')));
 const safe=safeQuantitativeAudit({numericStatus:'partial',numericSyntaxRepairs:2,numericSyntaxRepairMs:'PRIVATE',
  numericDrafts:[{stage:'syntax',format:'invalid_json',status:'failed',offset:decoded.offset,reasons:[{kind:'candidate',code:'invalid_candidate',id:'PRIVATE'}]}]});
 assert.equal(safe.numericSyntaxRepairs,undefined);assert.equal(safe.numericSyntaxRepairMs,undefined);
 assert(!JSON.stringify(safe).includes('PRIVATE'));assert(!JSON.stringify(safe).includes('offset'));
 console.log('syntax only: one shared attempt, no content-triggered rewrite or tools, exact diagnostics, auth/cancel/deadline, snapshot mutation and audit isolation passed');
}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
