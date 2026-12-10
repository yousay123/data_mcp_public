import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, openSync, closeSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachClaudeProtocol } from '../src/result-agent/claude-cli.js';
import { createExecutionSources } from '../src/result-agent/execution-sources.js';
import { snapshotExecutionFiles } from '../src/result-agent/execution-files.js';
import { verifyQuantitativeCandidate } from '../src/result-agent/quantitative-verification.js';
const root=mkdtempSync(join(tmpdir(),'claude-output-evidence-'));mkdirSync(join(root,'tmp'));
const tempFd=openSync(join(root,'tmp'),'r'),rootFd=openSync(root,'r');
try {
 for(const mode of ['stdout','file','failed','direct_write','unpaired','metadata']){
  const taskId='synthetic-session';
  const commands=[];
  const evidence=createExecutionSources({onCommand:event=>commands.push(event),snapshot:(previous,writtenPaths)=>snapshotExecutionFiles({temporaryFd:tempFd,rootFd,root,python:'python3',deadlineMs:Date.now()+10000},previous,writtenPaths)});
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
 const code=mode==='direct_write'?'print("done")':mode==='file'?'from pathlib import Path\\nPath("tmp/computed.txt").write_text(str(sum(n*17 for n in range(1,4))/100))':'print(sum(n*17 for n in range(1,4))/100)';
 const result=cp.spawnSync('python3',['-c',code],{encoding:'utf8'});
 emit({type:'user',...(mode==='metadata'?{}:{tool_use_result:{stdout:result.stdout,stderr:''}}),message:{role:'user',content:[{type:'tool_result',tool_use_id:'calculation',is_error:mode==='failed',content:mode==='metadata'?'Wall time: 6543.21 seconds':result.stdout}]}});
 emit({type:'result',subtype:'success',result:mode==='direct_write'?'值 76543.21。结论保留。':mode==='metadata'?'值 6543.21。结论保留。':'值 1.02。结论保留。'});
 `;
  const child=spawn(process.execPath,['-e',program],{cwd:root,stdio:['pipe','pipe','pipe']});
  const close=new Promise((r,j)=>{child.once('close',r);child.once('error',j);});
  let reply;const complete=new Promise((resolve,reject)=>attachClaudeProtocol(child,{model:'synthetic',taskId,audit:{},timing:{startTurn(){},endTurn(){},item(){},imageToolRequested(){}},fail:reject,complete:text=>{reply=text;resolve();},executionSources:evidence,maxBytes:100000,countBytes(){}}));
  await complete;await close;evidence.finish();
  if(mode!=='unpaired'){
   assert(commands.some(event=>event.phase==='start'&&event.command==='python synthetic calculation 87654.32'));
   assert(commands.some(event=>event.phase==='complete'&&event.success===(mode!=='failed')));
  }else assert.equal(commands.length,0);

  const envelope={manifest:{columns:['value']},rows:[{value:'9.87'}]};
  const checked=await verifyQuantitativeCandidate({candidate:reply,envelope,source:Buffer.from(JSON.stringify(envelope)),files:[],deadlineMs:Date.now()+10000,executionSources:evidence.read()});
  if(['stdout','file'].includes(mode)){assert(checked.markdown.includes('1.02'),mode);assert.equal(checked.audit.numericOmittedCount,0);}
  else {assert.equal(checked.audit.numericOmittedCount,1,mode);assert(checked.markdown.includes('结论保留'));}
 }
 console.log('Claude execution evidence: actual Python stdout/files, failed/unpaired output exclusion and directly written result exclusion passed');
} finally {closeSync(tempFd);closeSync(rootFd);rmSync(root,{recursive:true,force:true});}
