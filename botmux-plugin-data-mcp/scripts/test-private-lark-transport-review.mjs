import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,realpathSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const executor = process.env.DATA_MCP_PRIVATE_TRANSPORT_REVIEW_ENTRY || new URL('../src/mcp/private-lark-executor.js',import.meta.url).href;
const {runIsolated}=await import(executor);
const root=realpathSync(mkdtempSync(join(tmpdir(),'private-lark-transport-review-')));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const results=[];
async function scenario(name,fn){try{await fn();results.push({name,passed:true});}catch(error){results.push({name,passed:false,error:error.message});}}
let ordinal=0;
const env=()=>({PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root});
async function waitFor(path){for(let n=0;n<80;n++){if(existsSync(path))return;await pause(25);}throw new Error('component transport did not start');}
try{
 await scenario('live broker control permits its task-local effect',async()=>{
  const marker=join(root,'control-'+(++ordinal));const result=await runIsolated(realpathSync('/bin/sh'),['-c','/usr/bin/touch '+marker],env(),root,()=>{},3000);assert.equal(result.exitCode,0);assert.equal(existsSync(marker),true);
 });
 await scenario('broker SIGKILL prevents a later tool effect',async()=>{
  const start=join(root,'start-'+(++ordinal)),effect=join(root,'effect-'+ordinal),parent=join(root,'parent-'+ordinal+'.mjs');
  writeFileSync(parent,`import {runIsolated} from ${JSON.stringify(executor)};await runIsolated(${JSON.stringify(realpathSync('/bin/sh'))},['-c',${JSON.stringify('/usr/bin/touch '+start+'; /bin/sleep 1; /usr/bin/touch '+effect)}],${JSON.stringify(env())},${JSON.stringify(root)},()=>{},10000);`);
  const child=spawn(process.execPath,[parent],{env:process.env,stdio:['ignore','pipe','pipe']});
  try{await waitFor(start);child.kill('SIGKILL');await new Promise(r=>child.once('close',r));await pause(1300);assert.equal(existsSync(effect),false,'transport produced an effect after broker death');}finally{child.kill('SIGKILL');}
 });
 await scenario('authority cancellation prevents delayed effect',async()=>{
  const start=join(root,'start-'+(++ordinal)),effect=join(root,'effect-'+ordinal);let active=true;
  const task=runIsolated(realpathSync('/bin/sh'),['-c','/usr/bin/touch '+start+'; /bin/sleep 1; /usr/bin/touch '+effect],env(),root,()=>{if(!active)throw new Error('component authority revoked');},10000);
  await waitFor(start);active=false;await assert.rejects(task,/authority_revoked/);await pause(1100);assert.equal(existsSync(effect),false);
 });
 await scenario('original timeout prevents delayed effect',async()=>{
  const effect=join(root,'effect-'+(++ordinal));await assert.rejects(runIsolated(realpathSync('/bin/sh'),['-c','/bin/sleep 1; /usr/bin/touch '+effect],env(),root,()=>{},150),/outcome_unknown/);await pause(1100);assert.equal(existsSync(effect),false);
 });
 console.log(JSON.stringify({suite:'private-lark-transport-review',results}));if(results.some(x=>!x.passed))process.exitCode=1;
}finally{rmSync(root,{recursive:true,force:true});}
