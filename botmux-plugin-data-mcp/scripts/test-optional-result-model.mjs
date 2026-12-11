import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInternalResultAgent } from '../src/result-agent/runtime.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { resolveSignedAppTestProfile } from '../src/mcp/signed-app-profile.js';
import { canonicalContext } from './test-result-context-fixture.mjs';
import { claudeTestRuntime } from './claude-test-runtime.mjs';
import { handleClaudeInference } from '../src/result-agent/claude-provider.js';
import { createNativeTiming } from '../src/result-agent/native-timing.js';
import { cliModel } from '../src/result-agent/model-selection.js';

// Protocol-only CLI fixtures use the real bridge, tokenizer and audit, with
// independently synthetic inputs/model names and no external inference service.
const root = mkdtempSync(join(tmpdir(), 'optional-result-model-'));
const cli = join(root, 'synthetic-cli');
writeFileSync(cli, `#!/usr/bin/env node
const rl=require('node:readline'),args=process.argv.slice(2);
const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
const claude=args.includes('--print');let model,base;
if(claude){model=args[args.indexOf('--model')+1];base=process.env.ANTHROPIC_BASE_URL;}
else base=JSON.parse(args.find(x=>x.startsWith('model_providers.result_internal.base_url=')).split('=').slice(1).join('='));
rl.createInterface({input:process.stdin}).on('line',async line=>{
 const p=JSON.parse(line);
 if(!claude){if(p.method==='thread/start')model=p.params.model;if(p.id!==undefined)send({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic-thread'}}:p.method==='turn/start'?{turn:{id:'synthetic-turn'}}:{}});if(p.method!=='turn/start')return;}
 else {if(p.type!=='user')return;send({type:'system',subtype:'init',session_id:p.session_id,model,tools:[]});}
 try {
  const body=claude?{model,stream:true,max_tokens:64,messages:[{role:'user',content:'Synthetic input.'}]}:{model,stream:true,input:[]};
  const response=await fetch(base+(claude?'/v1/messages':'/responses'),{method:'POST',headers:{authorization:'Bearer '+process.env.RESULT_TASK_KEY,'content-type':'application/json'},body:JSON.stringify(body)});
  if(!response.ok)throw Error('synthetic_bridge_rejected');await response.text();
  if(claude)send({type:'result',subtype:'success',is_error:false,session_id:p.session_id,result:'Synthetic summary.'});
  else {send({method:'item/completed',params:{item:{type:'agentMessage',text:'Synthetic summary.'}}});send({method:'turn/completed',params:{turn:{status:'completed'}}});}
 } catch {if(claude)send({type:'result',subtype:'error',is_error:true,session_id:p.session_id});else send({method:'turn/completed',params:{turn:{status:'failed'}}});}
});`, { mode: 0o700 });
let calls = [];
const responseModel = 'synthetic/served-model-v2';
const server = createServer(async (req, res) => {
 let text = ''; for await (const part of req) text += part;
 const body = JSON.parse(text); calls.push({ path:req.url, body, authorization:req.headers.authorization });
 if(req.url==='/tokenize'){res.end(JSON.stringify({count:128,max_model_len:8192}));return;}
 res.writeHead(200,{'content-type':'text/event-stream'});
 if(req.url==='/v1/responses'){
  res.write(`data: ${JSON.stringify({type:'response.created',response:{model:responseModel}})}\n\n`);
  res.end(`data: ${JSON.stringify({type:'response.completed',response:{model:responseModel}})}\n\n`);
 }else{
  assert.equal(req.url,'/v1/chat/completions');
  res.write(`data: ${JSON.stringify({model:responseModel,choices:[{index:0,delta:{content:'Synthetic summary.'},finish_reason:'stop'}]})}\n\n`);
  res.end('data: [DONE]\n\n');
 }
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
try{
 const columns=[{name:'value',type:'String'}],base=`http://127.0.0.1:${server.address().port}`;
 // Claude's whole-process sandbox is macOS-only. Test its HTTP bridge on
 // every platform; additionally exercise the full CLI path where supported.
 for(const selected of [undefined,'synthetic/requested-model']){
  calls=[];
  const audit={}, failures=[], requests=new Set(), finishers=new Set();
  const config={model:selected,endpoint:new URL(base+'/v1/chat/completions'),apiKey:'SYNTHETIC_KEY',deadlineMs:Date.now()+15000};
  const gateway=createServer(async(req,res)=>{
   let text='';for await(const part of req)text+=part;
   try{await handleClaudeInference(JSON.parse(text),res,{config,runtimeConfig:{value:()=>undefined},
    check(){},audit,timing:createNativeTiming(),requests,finishers,fail:error=>failures.push(error.message)});}
   catch{res.writeHead(500);res.end();}
  });
  await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));
  try{
   const response=await fetch(`http://127.0.0.1:${gateway.address().port}/v1/messages`,{
    method:'POST',signal:AbortSignal.timeout(15000),body:JSON.stringify({model:cliModel(config),stream:true,max_tokens:64,
     messages:[{role:'user',content:'Synthetic input.'}]})});
   assert.equal(response.status,200);
   const stream=await response.text();assert(stream.includes('message_stop'));
   assert.deepEqual(failures,[]);assert.equal(calls.length,1);
   assert.equal(Object.hasOwn(calls[0].body,'model'),selected!==undefined);
   assert.equal(calls[0].body.model,selected);assert.equal(calls[0].authorization,'Bearer SYNTHETIC_KEY');
   assert.equal(audit.responseModel,responseModel);
   const store=new ResultStore({pluginHome:root,secret:'s'.repeat(32)});
   store.audit({appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic_session'},'om_synthetic','Synthetic question',1,'result_agent_succeeded',Date.now(),audit);
   assert.equal(JSON.parse(readFileSync(store.auditPath,'utf8').trim().split('\n').at(-1)).response_model,responseModel);
  }finally{
   for(const finish of finishers)finish();for(const request of requests)request.destroy();
   gateway.closeAllConnections();await new Promise(resolve=>gateway.close(resolve));
  }
 }
 for(const kind of process.platform==='darwin'?['codex','claude']:['codex'])for(const selected of [undefined,'synthetic/requested-model']){
  calls=[];
  const values={...(kind==='claude'?claudeTestRuntime():{}),DATA_MCP_RESULT_CLI_KIND:kind,
   DATA_MCP_RESULT_CLI_BIN:cli,DATA_MCP_SERVICE_SOCKET_PATH:'/synthetic/socket',DATA_MCP_INTERNAL_AUTH_TOKEN:'SYNTHETIC_AUTH',
   DATA_MCP_RESULT_MODEL_ENDPOINT:base+'/v1/chat/completions',DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:base+'/tokenize',
   DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',DATA_MCP_RESULT_MODEL_API_KEY:'SYNTHETIC_KEY',
   ...(selected===undefined?{}:{DATA_MCP_RESULT_MODEL:selected})};
  const profilePath=join(root,`profile-${kind}-${selected===undefined?'default':'explicit'}.env`);
  writeFileSync(profilePath,Object.entries(values).map(([key,value])=>`${key}=${value}`).join('\n')+'\n',{mode:0o600});
  const profile=resolveSignedAppTestProfile({requestLarkAppId:'cli_synthetic'},
   {DATA_MCP_TEST_PROFILE_APP_ID:'cli_synthetic',DATA_MCP_TEST_PROFILE_ENV_FILE:profilePath});
  const result=await runInternalResultAgent({taskId:randomUUID(),pluginHome:root,runtimeConfig:{value:key=>profile[key]},
   result:{status:'success',columns,rows:[{value:'7'}],row_count:1,truncated:false,result_context:canonicalContext(columns)},
   question:'Summarize synthetic input.',requestedOutputs:['analysis'],deadlineMs:Date.now()+15000});
  assert.equal(result.markdown,'Synthetic summary.');
  assert(calls.some(call=>call.path==='/tokenize'));
  assert(calls.some(call=>call.path===(kind==='claude'?'/v1/chat/completions':'/v1/responses')));
  for(const call of calls){assert.equal(Object.hasOwn(call.body,'model'),selected!==undefined);assert.equal(call.body.model,selected);assert.equal(call.authorization,'Bearer SYNTHETIC_KEY');}
  assert.equal(result.audit.contextLimitTokens,8192);
  assert.equal(result.audit.modelId,selected);assert.equal(result.audit.responseModel,responseModel);
  const store=new ResultStore({pluginHome:root,secret:'s'.repeat(32)});
  store.audit({appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic_session'},'om_synthetic','Synthetic question',1,'result_agent_succeeded',Date.now(),result.audit);
  const audit=JSON.parse(readFileSync(store.auditPath,'utf8').trim().split('\n').at(-1));
  assert.equal(audit.response_model,responseModel);assert.equal(audit.model_id,selected);
  assert(!JSON.stringify(audit).includes('SYNTHETIC_KEY'));
 }
 const store=new ResultStore({pluginHome:root,secret:'s'.repeat(32)});
 for(const model of ['PRIVATE\nTEXT','x'.repeat(161)]){
  store.audit({appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic_session'},'om_synthetic','Synthetic question',1,'result_agent_succeeded',Date.now(),{responseModel:model});
  assert(!Object.hasOwn(JSON.parse(readFileSync(store.auditPath,'utf8').trim().split('\n').at(-1)),'response_model'));
 }
 console.log('optional model: cross-platform Claude HTTP bridge, supported CLI paths, chat/tokenize omission, explicit model, response audit and signed profiles passed');
}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
