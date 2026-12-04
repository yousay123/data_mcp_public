import { quantitativeTestPython } from './quantitative-test-python.mjs';
import { createQuantitativeTaskRunner } from '../src/result-agent/verification-repair.js';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { quantitativePolicyEnabled, verifyQuantitativeCandidate, assertQuantitativeSeal, appendQuantitativeStorageNotice } from '../src/result-agent/quantitative-verification.js';
import { userFailureMarkdown } from '../src/mcp/user-failure-delivery.js';
if(process.env.BOTMUX_FENCED_RUN!=='1')throw new Error('fenced_runtime_required');
const root=mkdtempSync(join(tmpdir(),'numeric-boundary-'));
const envelope={manifest:{columns:[{name:'a'}]},rows:[{a:'0.10'},{a:'0.20'}]};
const base={schema_version:1,markdown:'结果如下。 {{fact:t}}',facts:{t:{expression:{op:'sum',column:'a',input:{op:'source'}}}}};
const args={envelope,source:Buffer.from(JSON.stringify(envelope)),files:[],outbound:root,taskId:randomUUID(),python:quantitativeTestPython(),deadlineMs:Date.now()+30000};
try {
 const config={value:name=>name==='DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID'?'cli_test':undefined};
 assert.equal(quantitativePolicyEnabled({protectedResult:true,appId:'cli_test',runtimeConfig:config}),true);
 for(const args of [{protectedResult:false,appId:'cli_test'},{protectedResult:true,appId:'cli_other'},{protectedResult:true,appId:undefined}])
  assert.equal(quantitativePolicyEnabled({...args,runtimeConfig:config}),false);
 assert.equal(quantitativePolicyEnabled({protectedResult:true,appId:'cli_test',runtimeConfig:{value:()=>undefined}}),false);
 const good=await verifyQuantitativeCandidate({...args,candidate:JSON.stringify(base)});
 assert(good.markdown.includes('0.30'));assertQuantitativeSeal(good);
 appendQuantitativeStorageNotice(good);assertQuantitativeSeal(good);
 assert.throws(()=>assertQuantitativeSeal({...good,markdown:good.markdown+'999'}),/numeric_seal_changed/);
 const wrong={...base,markdown:'只有 999 '+base.markdown};
 await assert.rejects(verifyQuantitativeCandidate({...args,candidate:JSON.stringify(wrong)}),/numeric_validation_failed/);
 const partial=await verifyQuantitativeCandidate({...args,candidate:JSON.stringify(wrong),partial:true});
 assert(partial.markdown.includes('0.30'));assert(!partial.markdown.includes('999'));assert.equal(partial.quantitativeSeal.status,'partial');
 await assert.rejects(verifyQuantitativeCandidate({...args,candidate:'{}',partial:true}),/numeric_validation_failed/);
 const controller=new AbortController();controller.abort();
 await assert.rejects(verifyQuantitativeCandidate({...args,candidate:JSON.stringify(base),signal:controller.signal}),/timeout/);
 await assert.rejects(verifyQuantitativeCandidate({...args,candidate:JSON.stringify(base),deadlineMs:Date.now()-1}),/timeout/);
 const unreferenced=await verifyQuantitativeCandidate({...args,envelope:{manifest:{columns:[{name:'a',type:'Int64'}]},rows:[{a:1},{a:2}]},candidate:JSON.stringify({...base,charts:{unused:{expression:{op:'source'},x:'a',series:[{column:'a',kind:'line'}]}}})});
 assert(unreferenced.markdown.includes('本次查询返回范围'));assert(unreferenced.markdown.includes('verified-unused.png'));
 const incompleteEnvelope={...envelope,manifest:{...envelope.manifest,truncated:true}};
 const incomplete=await verifyQuantitativeCandidate({...args,envelope:incompleteEnvelope,candidate:JSON.stringify({...base,markdown:'观察如下。{{table:t}}{{chart:c}}',tables:{t:{expression:{op:'source'}}},charts:{c:{expression:{op:'source'},x:'a',series:[{column:'a',kind:'line'}]}}})});
 assert.equal(incomplete.quantitativeSeal.status,'partial');assert(incomplete.markdown.includes('结果不完整'));assert(!incomplete.markdown.includes('已核验数据图'));
 assert(incomplete.markdown.includes('观察如下。\n\n> '));assert(/\n\n!\[结果不完整的数据图\]/.test(incomplete.markdown));assertQuantitativeSeal(incomplete);
 const qualitative=await verifyQuantitativeCandidate({...args,candidate:JSON.stringify({schema_version:1,markdown:'这是需要进一步解释的现象。1月范围尚待确认。请核实口径。'}),partial:true});
 assert.equal(qualitative.quantitativeSeal.status,'partial');assert(qualitative.markdown.includes('这是需要进一步解释的现象'));assert(!qualitative.markdown.includes('1月'));assertQuantitativeSeal(qualitative);
 const fake=join(root,'slow-python');
 writeFileSync(fake,`#!/bin/sh\nexec '${args.python.replaceAll("'","'\\''")}' -c 'import time;time.sleep(30)'\n`,{mode:0o700});
 const runningAbort=new AbortController();
 const delayed=verifyQuantitativeCandidate({...args,python:fake,candidate:JSON.stringify(base),signal:runningAbort.signal});
 setTimeout(()=>runningAbort.abort(),60);
 await assert.rejects(delayed,/numeric_verifier_failed|timeout/);
 const file=join(root,'file.txt');writeFileSync(file,'source bytes');
 const output=await verifyQuantitativeCandidate({...args,files:[{path:file,filename:'custom.txt',type:'document'}],candidate:JSON.stringify(base)});
 assert(output.markdown.includes('自由附件尚未接入程序核验'));assertQuantitativeSeal(output);assert.equal(output.files.length,0);assert.equal(output.discardedFiles.length,1);
 const disguised=await verifyQuantitativeCandidate({...args,files:[{path:file,filename:'fake.png',type:'chart'}],candidate:JSON.stringify(base)});assert.equal(disguised.files.length,0);
 // Pause the real verifier subprocess while its immutable request is queued.
 // Replacing the source pathname must not re-bless different bytes as an image.
 const race=mkdtempSync(join(root,'race-')), image=join(race,'custom.png'), mark=join(race,'started'), release=join(race,'release');
 execFileSync(args.python,['-c','from PIL import Image;import sys;Image.new("RGB",(2,2),"white").save(sys.argv[1])',image]);
 const wrapper=join(race,'delayed-python');
 writeFileSync(wrapper,`#!/usr/bin/env python3\nimport pathlib,time,os,sys\npathlib.Path(${JSON.stringify(mark)}).write_text('started')\nwhile not pathlib.Path(${JSON.stringify(release)}).exists():time.sleep(.01)\nos.execvp(${JSON.stringify(args.python)},[${JSON.stringify(args.python)}]+sys.argv[1:])\n`,{mode:0o700});
 const withChart={...base,charts:{c:{expression:{op:'source'},x:'a',series:[{column:'a',kind:'line'}]}}};
 const pending=verifyQuantitativeCandidate({...args,candidate:JSON.stringify(withChart),outbound:race,python:wrapper,files:[{path:image,filename:'custom.png',type:'chart'}]});
 for(let i=0;i<150&&!existsSync(mark);i++)await new Promise(r=>setTimeout(r,20));
 assert(existsSync(mark));writeFileSync(image,'not an image: amount=999999');writeFileSync(release,'go');
 await assert.rejects(pending,/numeric_artifact_changed/);
 assert(!readdirSync(race).some(name=>name.startsWith('result-agent-')),'late seal failure must clean generated chart');
 // Context fallback shares the same repair budget, rather than opening a
 // second pair of candidate/repair tasks after a context exception.
 const attempts=[];const originalDeadline=Date.now()+30000;
 const validation=()=>Object.assign(new Error('result_agent_numeric_validation_failed'),{numericCandidate:'private draft',numericFeedback:[],resultAgentAudit:{modelAttemptCount:1}});
 const runner=createQuantitativeTaskRunner({taskOptions:{numericVerification:true,taskId:randomUUID(),config:{deadlineMs:originalDeadline}},checkTime:()=>assert(Date.now()<originalDeadline),combineAudit:(a,b)=>({...a,...b}),runTask:async options=>{
  attempts.push(options);
  if(attempts.length===1)throw validation();
  if(attempts.length===2)throw new Error('result_agent_context_budget_exceeded');
  return {audit:{},markdown:'verified partial'};
 }});
 await assert.rejects(runner({}),/context_budget_exceeded/);
 await runner({contextEvidence:{}});
 assert.equal(attempts.length,3);assert(attempts[1].numericRepair);assert(attempts[2].numericRepair);
 assert(attempts.every(o=>o.config.deadlineMs===originalDeadline));
 let blockedAttempts=0;
 const blocked=createQuantitativeTaskRunner({taskOptions:{numericVerification:true},checkTime:()=>{},combineAudit:()=>({}),runTask:async()=>{blockedAttempts++;throw Object.assign(validation(),{resultAgentAudit:{hostToolEffectsPossible:true}})}});
 await assert.rejects(blocked({}),/numeric_validation_failed/);assert.equal(blockedAttempts,1);
 let limitedAttempts=0;
 const limited=createQuantitativeTaskRunner({taskOptions:{numericVerification:true},checkTime:()=>{},combineAudit:()=>({}),runTask:async()=>{
  limitedAttempts++;if(limitedAttempts===2)throw new Error('result_agent_context_budget_exceeded');throw validation();
 }});
 await assert.rejects(limited({}),/context_budget_exceeded/);
 await assert.rejects(limited({contextEvidence:{}}),/numeric_validation_failed/);assert.equal(limitedAttempts,3);
 let expiredAttempts=0;
 const expired=createQuantitativeTaskRunner({taskOptions:{numericVerification:true},checkTime:()=>{throw new Error('result_agent_timeout')},combineAudit:()=>({}),runTask:async()=>{expiredAttempts++;throw validation();}});
 await assert.rejects(expired({}),/result_agent_timeout/);assert.equal(expiredAttempts,1);
 const failure=userFailureMarkdown({error_code:'result_agent_numeric_validation_failed'});
 assert(failure.includes('numeric_verification'));assert(!failure.includes('已完成核验'));
 console.log('numeric boundary: app/protection opt-in, independent Decimal, bounded partial/failure, deadline/cancel, trusted notice and file/body mutation passed');
} finally {rmSync(root,{recursive:true,force:true});}
