import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, openSync, closeSync, rmSync, readFileSync, readdirSync, existsSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachClaudeProtocol } from '../src/result-agent/claude-cli.js';
import { createExecutionSources } from '../src/result-agent/execution-sources.js';
import { snapshotExecutionFiles } from '../src/result-agent/execution-files.js';
import { verifyQuantitativeCandidate } from '../src/result-agent/quantitative-verification.js';
import { createTaskDiagnostics } from '../src/result-agent/task-diagnostics.js';
import { safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
const root=mkdtempSync(join(tmpdir(),'claude-output-evidence-'));mkdirSync(join(root,'tmp'));
const tempFd=openSync(join(root,'tmp'),'r'),rootFd=openSync(root,'r');
const diagnosticRoot=join(root,'plugin','active-results-v1','numeric-task-debug');
try {
 for(const mode of ['stdout','file','failed','direct_write','unpaired','metadata','failed_text','failed_blocks','failed_structured','failed_hybrid','failed_unknown','failed_long','failed_off']){
  const taskId='synthetic-session';
  const commands=[];
  const diagnostics=createTaskDiagnostics({pluginHome:join(root,'plugin'),numericVerification:true,trustedAppId:'cli_synthetic',deadlineMs:Date.now()+10000,
   runtimeConfig:{value:key=>key==='DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID'&&mode!=='failed_off'?'cli_synthetic':undefined}});
  const countBefore=existsSync(diagnosticRoot)?readdirSync(diagnosticRoot).length:0;
  const evidence=createExecutionSources({onCommand:event=>{commands.push(event);diagnostics?.observe(event);},snapshot:(previous,writtenPaths)=>snapshotExecutionFiles({temporaryFd:tempFd,rootFd,root,python:'python3',deadlineMs:Date.now()+10000},previous,writtenPaths)});
  const failureCode='import sys\nprint(sum(n*17 for n in range(1,4))/100)\nprint("SYNTHETIC_FAILURE" + '+(mode==='failed_long'?'"中" * 30000':'""')+' + "SYNTHETIC_ERROR_TAIL", file=sys.stderr)\nraise SystemExit(7)';
  const program=`
 const fs=require('fs'),cp=require('child_process');const mode=${JSON.stringify(mode)},session_id=${JSON.stringify(taskId)};
 const emit=x=>console.log(JSON.stringify({...x,session_id}));
 emit({type:'system',subtype:'init',model:'synthetic',tools:['Bash','Write']});
 if(mode==='direct_write'){
  emit({type:'assistant',message:{content:[{type:'tool_use',id:'write',name:'Write',input:{file_path:'tmp/direct.txt'}}]}});
  fs.writeFileSync('tmp/direct.txt','76543.21');
  emit({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'write',content:'written'}]}});
 }
 if(mode!=='unpaired')emit({type:'assistant',message:{content:[{type:'tool_use',id:'calculation',name:'Bash',input:{command:'python synthetic calculation 87654.32'}}]}});
 const code=mode.startsWith('failed_')?${JSON.stringify(failureCode)}:mode==='direct_write'?'print("done")':mode==='file'?'from pathlib import Path\\nPath("tmp/computed.txt").write_text(str(sum(n*17 for n in range(1,4))/100))':'print(sum(n*17 for n in range(1,4))/100)';
 const result=cp.spawnSync('python3',['-c',code],{encoding:'utf8'});
 let content=mode==='metadata'?'Wall time: 6543.21 seconds':result.stdout;
 let toolResult=mode==='metadata'?undefined:{stdout:result.stdout,stderr:''};
 if(mode.startsWith('failed_')){
  const prefix=mode==='failed_unknown'?'SYNTHETIC_UNKNOWN_STATUS':mode==='failed_blocks'?'Error: Exit code: '+result.status:'Exit code '+result.status;
  const text=prefix+'\\n'+result.stdout+result.stderr;content=text;toolResult=text;
  if(mode==='failed_blocks'){toolResult={};content=[{type:'text',text:prefix},{type:'text',text:result.stdout+result.stderr}];}
  if(mode==='failed_structured')toolResult={stdout:result.stdout,stderr:result.stderr,exit_code:result.status};
  if(mode==='failed_hybrid')toolResult={stdout:result.stdout,stderr:''};
 }
 emit({type:'user',...(toolResult===undefined?{}:{tool_use_result:toolResult}),message:{role:'user',content:[{type:'tool_result',tool_use_id:'calculation',is_error:mode==='failed'||mode.startsWith('failed_'),content}]}});
 emit({type:'result',subtype:'success',result:mode==='direct_write'?'值 76543.21。结论保留。':mode==='metadata'?'值 6543.21。结论保留。':'值 1.02。结论保留。'});
 `;
  const child=spawn(process.execPath,['-e',program],{cwd:root,stdio:['pipe','pipe','pipe']});
  const close=new Promise((r,j)=>{child.once('close',r);child.once('error',j);});
  let reply;const complete=new Promise((resolve,reject)=>attachClaudeProtocol(child,{model:'synthetic',taskId,audit:{},timing:{startTurn(){},endTurn(){},item(){},imageToolRequested(){}},fail:reject,complete:text=>{reply=text;resolve();},executionSources:evidence,maxBytes:512*1024,countBytes(){}}));
  await complete;await close;evidence.finish();
  if(mode!=='unpaired'){
   assert(commands.some(event=>event.phase==='start'&&event.command==='python synthetic calculation 87654.32'));
   assert(commands.some(event=>event.phase==='complete'&&event.success===(mode!=='failed'&&!mode.startsWith('failed_'))));
  }else assert.equal(commands.length,0);

  const envelope={manifest:{columns:['value']},rows:[{value:'9.87'}]};
  const checked=await verifyQuantitativeCandidate({candidate:reply,envelope,source:Buffer.from(JSON.stringify(envelope)),files:[],deadlineMs:Date.now()+10000,executionSources:evidence.read()});
  if(['stdout','file'].includes(mode)){assert(checked.markdown.includes('1.02'),mode);assert.equal(checked.audit.numericOmittedCount,0);}
  else {assert.equal(checked.audit.numericOmittedCount,1,mode);assert(checked.markdown.includes('结论保留'));}
  const id=diagnostics?.finish(tempFd);
  if(mode==='failed_off'){
   assert.equal(diagnostics,undefined);assert.equal(id,undefined);assert.equal(readdirSync(diagnosticRoot).length,countBefore);
  }else{
   assert.match(id,/^[a-f0-9]{32}$/);
   const archive=join(diagnosticRoot,id),file=join(archive,'commands.json');
   assert.equal(lstatSync(archive).mode&0o777,0o700);assert.equal(lstatSync(file).mode&0o777,0o600);
   const records=JSON.parse(readFileSync(file,'utf8'));
   if(mode.startsWith('failed_')){
    assert.equal(records.length,1);assert.equal(records[0].status,'failed');
    assert.equal(records[0].exitCode,mode==='failed_unknown'?null:7);
    const output=records[0].combinedOutput??records[0].stderr;
    assert(typeof output==='string'&&output.includes('SYNTHETIC_FAILURE'),'private snapshot retains actual failed-script errors');
    assert(!evidence.read().outputs.some(text=>text.includes('SYNTHETIC_FAILURE')));
    if(mode==='failed_long'){
     assert(!output.includes('SYNTHETIC_ERROR_TAIL'),'oversized diagnostic keeps the prefix and drops the tail');
     assert(!output.includes('\ufffd'));assert(JSON.parse(readFileSync(join(archive,'meta.json'),'utf8')).partial);
    }else assert(output.includes('SYNTHETIC_ERROR_TAIL'));
    if(['failed_structured','failed_hybrid'].includes(mode))assert.equal(records[0].stdout,'1.02\n');
   }
   if(records.length&&mode!=='failed'&&!mode.startsWith('failed_'))assert.equal(records[0].combinedOutput,null,'successful tool prose is not captured by the failure-only diagnostic path');
   assert(!JSON.stringify(safeQuantitativeAudit({...checked.audit,commands:records})).includes('SYNTHETIC_FAILURE'));
  }
 }
 console.log('Claude execution evidence: actual Python stdout/files, failed/unpaired output exclusion and directly written result exclusion passed');
} finally {closeSync(tempFd);closeSync(rootFd);rmSync(root,{recursive:true,force:true});}
