import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, openSync, closeSync, writeFileSync, readFileSync, readdirSync, lstatSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createTaskDiagnostics, startTaskDiagnosticCleanup, sweepTaskDiagnostics } from '../src/result-agent/task-diagnostics.js';
import { createExecutionSources } from '../src/result-agent/execution-sources.js';
import { safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
const python=process.env.DATA_MCP_DIAGNOSTIC_TEST_PYTHON || 'python3';
const root=mkdtempSync(join(tmpdir(),'numeric-debug-')),tmp=join(root,'tmp');mkdirSync(tmp);
const fd=openSync(tmp,'r');const parent=join(root,'plugin');
let gate='cli_synthetic';
const options={pluginHome:parent,numericVerification:true,trustedAppId:'cli_synthetic',deadlineMs:Date.now()+60000,
 runtimeConfig:{value:key=>key==='DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID'?gate:key==='DATA_MCP_RESULT_CLI_PYTHON'?python:undefined}};
const archive=join(parent,'active-results-v1','numeric-task-debug');
try{
 for(const extra of [{numericVerification:false},{trustedAppId:'cli_other'},{runtimeConfig:{value:()=>undefined}}]){
  assert.equal(createTaskDiagnostics({...options,...extra}),undefined);
  startTaskDiagnosticCleanup({...options,...extra});sweepTaskDiagnostics({...options,...extra});
  assert(!existsSync(archive),'off/wrong-app paths do not retain or create anything');
 }
 writeFileSync(join(tmp,'synthetic.py'),'print(13 * 19)');writeFileSync(join(tmp,'result.bin'),Buffer.from([0,2,4,6]));
 const outside=join(root,'outside.txt');writeFileSync(outside,'DO_NOT_RETAIN_OUTSIDE');symlinkSync(outside,join(tmp,'symlink.txt'));
 const debug=createTaskDiagnostics(options),sources=createExecutionSources({onCommand:event=>debug.observe(event)});
 const originalDraft='SYNTHETIC_PRIVATE_DRAFT 87654.32。\r\n原稿Ａ，结论保留。\r\n';debug.draft(originalDraft);
 sources.start('a','python synthetic.py');sources.complete('a',{success:true,output:'247',stderr:'synthetic stderr',exitCode:0});
 sources.start('failed','python failing.py');sources.complete('failed',{success:false,output:'FAILED_OUTPUT_CANARY',stderr:'synthetic failure',exitCode:7});
 sources.complete('failed',{success:false,output:'REPLAY_CANARY',exitCode:7});
 sources.start('unfinished','python still-running.py');
 const id=debug.finish(fd);assert.match(id,/^[a-f0-9]{32}$/);assert.equal(debug.finish(fd),undefined);
 const path=join(archive,id);assert.equal(readFileSync(join(path,'draft.md'),'utf8'),originalDraft);assert(!sources.read().outputs.includes(originalDraft));assert.equal(readFileSync(join(path,'tmp','synthetic.py'),'utf8'),'print(13 * 19)');
 assert.deepEqual(readFileSync(join(path,'tmp','result.bin')),Buffer.from([0,2,4,6]));assert(!existsSync(join(path,'tmp','symlink.txt')));
 const records=JSON.parse(readFileSync(join(path,'commands.json'),'utf8'));
 assert.equal(records.length,3);assert.equal(records[0].command,'python synthetic.py');assert.equal(records[0].stderr,'synthetic stderr');assert.equal(records[1].exitCode,7);assert.equal(records[2].status,'unfinished');
 assert.equal(records[1].stdout,'FAILED_OUTPUT_CANARY');assert.equal(records[1].stderr,'synthetic failure');
 assert(!JSON.stringify(records).includes('REPLAY_CANARY'));assert(!sources.read().outputs.includes('FAILED_OUTPUT_CANARY'));
 const modes=directory=>{assert.equal(lstatSync(directory).mode&0o777,0o700);for(const name of readdirSync(directory)){const item=join(directory,name),s=lstatSync(item);if(s.isDirectory())modes(item);else assert.equal(s.mode&0o777,0o600);}};
 modes(archive);
 const audit=safeQuantitativeAudit({numericStatus:'partial',numericDiagnosticId:id,commands:records,tmp:path,draft:originalDraft});
 assert.equal(audit.numericDiagnosticId,id);assert(!JSON.stringify(audit).includes('CANARY'));assert(!JSON.stringify(audit).includes('SYNTHETIC_PRIVATE_DRAFT'));assert(!JSON.stringify(audit).includes('python'));assert(!JSON.stringify(audit).includes(root));
 for(const bad of ['../outside',path,'A'.repeat(32),1,{raw:'PRIVATE'}])assert.equal(safeQuantitativeAudit({numericStatus:'partial',numericDiagnosticId:bad}).numericDiagnosticId,undefined);
 for(let index=0;index<21;index++){
  const task=createTaskDiagnostics(options);task.observe({phase:'start',id:'x',command:'synthetic command'});
  assert(task.finish(fd));
 }
 assert.equal(readdirSync(archive).filter(name=>/^[a-f0-9]{32}$/.test(name)).length,20);
 assert(!existsSync(path),'oldest completed task is evicted');
 const pending=join(archive,'.pending-'+ 'a'.repeat(32));mkdirSync(pending,{mode:0o700});writeFileSync(join(pending,'partial.txt'),'SYNTHETIC_PARTIAL_COPY',{mode:0o600});
 let fakeNow=Date.now()+24*60*60*1000+1;let pulse;
 startTaskDiagnosticCleanup(options,{now:()=>fakeNow,setTimer:fn=>{pulse=fn;return{unref(){}};}});
 assert.equal(readdirSync(archive).filter(name=>/^[a-f0-9]{32}$/.test(name)).length,0);assert(!existsSync(pending),'interrupted pending capture is reclaimed under the writer lock');
 const again=createTaskDiagnostics(options);again.draft(originalDraft);const againId=again.finish(fd);assert(againId);assert(existsSync(join(archive,againId)));gate='cli_other';fakeNow+=1000;pulse();assert(!existsSync(join(archive,againId)),'periodic sweep removes expired tasks without a new query');
 gate='cli_synthetic';
 const expired=createTaskDiagnostics({...options,deadlineMs:Date.now()-1,cleanupDeadlineMs:Date.now()+500});assert(expired.finish(fd),'a business timeout can retain diagnostics within the existing parent cleanup allowance');
 // Exercise lock-serialized completion order independently from wall clock/id order.
 const archiveFd=openSync(archive,'r'),program=fileURLToPath(new URL('../src/result-agent/verification/task_diagnostics.py',import.meta.url));
 const capture=(id,now)=>JSON.parse(execFileSync(python,['-E','-s','-B',program],{encoding:'utf8',timeout:1000,
  input:JSON.stringify({op:'capture',id,now,commands:[]}),stdio:['pipe','pipe','pipe',archiveFd,fd]})).id;
 try{
  const clock=Date.now(),newer='e'.repeat(32),older='d'.repeat(32);
  assert.equal(capture(newer,clock+1000),newer);assert.equal(capture(older,clock),older);assert(existsSync(join(archive,newer)),'older request clock cannot erase a newer concurrent archive');
  sweepTaskDiagnostics(options,clock+24*60*60*1000+2000);
  const first='f'.repeat(32);assert.equal(capture(first,clock),first);
  const latest=[];for(let i=1;i<=20;i++){const id=i.toString(16).padStart(32,'0');assert.equal(capture(id,clock),id);latest.push(id);}
  assert.deepEqual(readdirSync(archive).filter(x=>/^[a-f0-9]{32}$/.test(x)).sort(),latest.sort(),'same-time cap follows completion order, not random id order');
 }finally{closeSync(archiveFd);}
 rmSync(join(tmp,'symlink.txt'));
 const interrupted=createTaskDiagnostics(options),interruptedId=interrupted.finish(fd,{interrupted:true});assert(interruptedId);assert.equal(JSON.parse(readFileSync(join(archive,interruptedId,'meta.json'),'utf8')).partial,true,'interrupted capture is never declared complete even before command events arrive');
 // Failure of optional retention never changes execution or evidence behavior.
 const bad=createTaskDiagnostics({...options,pluginHome:outside});assert.equal(bad.finish(fd),undefined);
 console.log('task diagnostics: app gate/off path, actual tmp bytes, paired command records, permissions, opaque audit, cap/TTL/periodic cleanup and optional failure passed');
}finally{closeSync(fd);rmSync(root,{recursive:true,force:true});}
