import assert from 'node:assert/strict';import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,existsSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {runIsolatedResultAgent} from '../src/mcp/result-agent-client.js';import {canonicalContext} from './test-result-context-fixture.mjs';
const root=mkdtempSync(join(tmpdir(),'native-parent-cleanup-')),fake=join(root,'fake-cli'),marker=join(root,'started.json');let currentChild;
writeFileSync(fake,`#!/usr/bin/env node
const fs=require('fs'),r=require('readline').createInterface({input:process.stdin});
r.on('line',line=>{const p=JSON.parse(line);if(p.id!==undefined)process.stdout.write(JSON.stringify({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic'}}:p.method==='turn/start'?{turn:{id:'synthetic-turn'}}:{}})+'\\n');if(p.method==='turn/start'){fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({child:process.pid,worker:process.ppid}));process.kill(process.ppid,'SIGSTOP');}});`,{mode:0o700});
const server=createServer((req,res)=>{req.resume();req.on('end',()=>res.end(JSON.stringify({count:100,max_model_len:262144})));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+server.address().port,columns=[{name:'x',type:'String'}];
async function scenario(mode,fn=runIsolatedResultAgent){
 const home=join(root,mode);const cfg={DATA_MCP_RESULT_MODEL_ENDPOINT:url+'/model',DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:url+'/tokenize',DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',DATA_MCP_RESULT_MODEL:'synthetic',DATA_MCP_RESULT_CLI_BIN:fake,...(mode==='explicit'?{DATA_MCP_RESULT_EXECUTOR:'native_cli'}:{})};
 try{
  await assert.rejects(fn({result:{status:'success',datasource:'tchouse-c',columns,rows:[{x:'NEW_SYNTHETIC_PARENT_CLEANUP'}],row_count:1,truncated:false,truncation_uncertain:false,result_context:canonicalContext(columns)},question:'Synthetic only.',requestedOutputs:['analysis'],pluginHome:home,runtimeConfig:{value:k=>cfg[k]},timeoutMs:1800}),/result_agent_timeout/);
  assert(existsSync(marker),'fault must be injected after native preparation');currentChild=JSON.parse(readFileSync(marker)).child;
  assert.deepEqual(readdirSync(join(home,'active-results-v1/native-tasks')),[],'parent must clean the default native task even after worker SIGKILL');
 }finally{if(existsSync(marker)){currentChild=JSON.parse(readFileSync(marker)).child;try{process.kill(currentChild,'SIGKILL');}catch{}rmSync(marker);currentChild=undefined;}}
}
try{
 await scenario('default');await scenario('explicit');
 if(process.argv.includes('--mutation')){
  const url=new URL('../src/mcp/result-agent-client.js',import.meta.url);let s=readFileSync(url,'utf8');const needle="    try{rmSync(join(options.pluginHome,'active-results-v1','native-tasks',taskId),{recursive:true,force:true});}catch{}";assert(s.includes(needle));s=s.replace(needle,"    if(options.runtimeConfig.value('DATA_MCP_RESULT_EXECUTOR')==='native_cli'){"+needle+'}');s=s.replace(/from '(\.[^']+)'/g,(_,x)=>'from '+JSON.stringify(new URL(x,url).href));s=s.replace("const workerPath = fileURLToPath(new URL('../result-agent/worker.js', import.meta.url));",'const workerPath='+JSON.stringify(new URL('../src/result-agent/worker.js',import.meta.url).pathname)+';');
  const m=await import('data:text/javascript;base64,'+Buffer.from(s).toString('base64'));await scenario('mutated',m.runIsolatedResultAgent);
 }
 console.log('default/explicit native parent cleanup after worker SIGKILL passed');
}finally{if(currentChild)try{process.kill(currentChild,'SIGKILL');}catch{}server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});}
