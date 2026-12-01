import {installFakeNativeCli} from './test-native-fixture.mjs';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,mkdirSync,readFileSync,writeFileSync,readdirSync,existsSync,symlinkSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {encodeProtectedJson,decodeProtectedJson} from '../src/result-agent/protected-payload.js';
import {prepareResultTransfer,receiveResultTransfer} from '../src/mcp/result-transfer.js';
import {runIsolatedResultAgent} from '../src/mcp/result-agent-client.js';
import {ResultStore} from '../src/mcp/result-store.js';
import {canonicalContext} from './test-result-context-fixture.mjs';
import {installFakeBotmux} from './test-botmux-fixture.mjs';
const home=mkdtempSync(join(tmpdir(),'protected-transfer-'));const identity={sessionId:'synth',unionId:'on_synth',appId:'cli_synth'},secret='synthetic-storage-binding-key-000000000';
const columns=['id','amount','padding','expected'].map(name=>({name,type:'String'}));
const rows=Array.from({length:900},(_,i)=>({id:'SYNTH_'+i,amount:'9007199254740993.125',padding:'SYNTHETIC_PRIVATE_PADDING_'.repeat(400),expected:'900'}));
const result={status:'success',datasource:'tchouse-c',query_id:'q_synthetic',rows,row_count:900,columns,truncated:false,truncation_uncertain:false,result_context:canonicalContext(columns)};
assert(Buffer.byteLength(JSON.stringify(result))>6*1024*1024);
const packed=encodeProtectedJson(result);assert.deepEqual(decodeProtectedJson(packed),result);
for(const bad of [{...packed,sha256:'0'.repeat(64)},{...packed,rawBytes:10},{...packed,data:packed.data.slice(0,-4)},{...packed,codec:'other'}])assert.throws(()=>decodeProtectedJson(bad),/protected_payload_invalid/);
const store=new ResultStore({pluginHome:home,secret});const record=store.put(identity,{result});
assert.deepEqual(store.read(identity).record.payload.result,result);
const path=store.recordPath(record.bindingKey);assert.equal(JSON.parse(readFileSync(path,'utf8')).payloadEncoding,'gzip-json-v1');assert(lstatSync(path).size<5*1024*1024);
store.touch(identity,{version:record.version,generationId:record.generationId});assert.equal(JSON.parse(readFileSync(path,'utf8')).payloadEncoding,'gzip-json-v1');assert.deepEqual(new ResultStore({pluginHome:home,secret}).read(identity).record.payload.result,result);
const literal=store.put({...identity,sessionId:'literal'},{codec:'gzip-json-v1',data:'literal',payloadEncoding:'literal'});assert.equal(store.read({...identity,sessionId:'literal'}).record.payload.data,'literal');
const file=prepareResultTransfer(result,home,1);assert.equal(file.metadata.resultTransferMode,'gzip_file');assert.equal(lstatSync(join(home,'result-transfers',file.transfer.file)).mode&0o777,0o600);assert.deepEqual(receiveResultTransfer(file.transfer,home),result);file.cleanup();assert.equal(readdirSync(join(home,'result-transfers')).length,0);
assert.throws(()=>receiveResultTransfer({file:'../other'},home),/transfer_invalid/);
const other=join(home,'other');writeFileSync(other,'SYNTHETIC');const fake='00000000-0000-4000-8000-000000000001.json';symlinkSync(other,join(home,'result-transfers',fake));assert.throws(()=>receiveResultTransfer({file:fake},home),/transfer_invalid/);rmSync(join(home,'result-transfers',fake));
let modelCalls=0;const server=createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{const data=JSON.parse(body);if(req.url==='/tokenize'){res.end(JSON.stringify({count:1000,max_model_len:262144}));return;}modelCalls++;
 if(data.user_request.includes('oversized cell')){res.writeHead(503);res.end('synthetic_failure');return;}
 assert.equal(data.rows.length,data.result_manifest.row_count);
 for(const row of data.rows)assert.equal(row.amount,'9007199254740993.125');
 res.end(JSON.stringify({markdown:'Synthetic complete result.'}));});});await new Promise(r=>server.listen(0,'127.0.0.1',r));const endpoint=`http://127.0.0.1:${server.address().port}`;
const config={DATA_MCP_RESULT_CLI_BIN:installFakeNativeCli(home,endpoint+'/model'),DATA_MCP_RESULT_MODEL_ENDPOINT:endpoint+'/v1/chat/completions',DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:endpoint+'/tokenize',DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',DATA_MCP_RESULT_MODEL:'synthetic',DATA_MCP_RESULT_MODEL_API_KEY:'SYNTHETIC_CONFIG_NOT_IN_TRANSFER'};
try{
 const isolated=await runIsolatedResultAgent({result,resultRequirements:{expected_row_count_column:'expected'},question:'Synthetic full-result validation',requestedOutputs:['analysis','excel'],pluginHome:home,runtimeConfig:{value:key=>config[key]}});
 assert.equal(isolated.audit.resultTransferMode,'gzip_inline');assert.equal(isolated.audit.completenessStatus,'passed');assert.equal(isolated.files.length,1);assert.equal(modelCalls,1);
 // High entropy forces the real input file path; an individual model request
 // remains bounded and fails explicitly instead of losing the transport data.
 const noisy={...result,rows:Array.from({length:2},(_,i)=>({id:'SYNTH_'+i,amount:'1',padding:randomBytes(4*1024*1024).toString('base64'),expected:'2'})),row_count:2};
 let failure;try{await runIsolatedResultAgent({result:noisy,question:'Synthetic oversized cell',requestedOutputs:['analysis'],pluginHome:home,runtimeConfig:{value:key=>config[key]}});}catch(error){failure=error;}
 assert(failure);assert.equal(failure.resultAgentAudit.resultTransferMode,'gzip_fd');assert.notEqual(failure.message,'result_agent_ipc_payload_too_large');assert.equal(readdirSync(join(home,'result-transfers')).length,0);
 const fileResult={...result,rows:Array.from({length:6},(_,i)=>({id:'SYNTH_FILE_'+i,amount:'9007199254740993.125',padding:randomBytes(900*1024).toString('base64'),expected:'6'})),row_count:6};
 const fullFile=await runIsolatedResultAgent({result:fileResult,resultRequirements:{expected_row_count_column:'expected'},question:'Synthetic full file transfer',requestedOutputs:['analysis','excel'],pluginHome:home,runtimeConfig:{value:key=>config[key]}});
 assert.equal(fullFile.audit.resultTransferMode,'gzip_fd');assert.equal(fullFile.audit.executionStrategy,'direct');assert.equal(fullFile.audit.completenessStatus,'passed');assert.equal(fullFile.files.length,1);assert.equal(readdirSync(join(home,'result-transfers')).length,0);
 await assert.rejects(runIsolatedResultAgent({result:fileResult,question:'Synthetic preparation deadline',requestedOutputs:['analysis'],timeoutMs:1,pluginHome:home,runtimeConfig:{value:key=>config[key]}}),/result_agent_timeout/);assert.equal(readdirSync(join(home,'result-transfers')).length,0);
 const svc=createServer((req,res)=>{req.resume();res.writeHead(200);res.end(JSON.stringify(result));});await new Promise(r=>svc.listen(0,'127.0.0.1',r));
 const fakeBot=installFakeBotmux(home),log=join(home,'sends.jsonl');
 async function runScenario(name,maxBytes){
  const pluginHome=join(home,name),envFile=join(home,name+'.env');const env={...config,DATA_MCP_RESULT_BINDING_HMAC_KEY:secret,...(maxBytes?{DATA_MCP_RESULT_MAX_BYTES:String(maxBytes)}:{})};writeFileSync(envFile,Object.entries(env).map(([k,v])=>k+'='+v).join('\n'),{mode:0o600});
  const caller={requestUserUnionId:'on_synth',requestUserOpenId:'ou_synth',requestLarkAppId:'cli_synth',senderType:'user',turnId:'om_synth_'+name};
  const requests=[{name:'deliver_query_result_for_user',arguments:{sql:'SELECT synthetic',query_plan_id:'qplan_synth',question:'Synthetic complete result',requested_outputs:['analysis','excel'],result_requirements:{expected_row_count_column:'expected'}},_meta:{botmuxTrustedCaller:caller}},
   {name:'get_query_delivery_status_for_user',arguments:{},_meta:{botmuxTrustedCaller:caller}},
   {name:'continue_query_result_for_user',arguments:{question:'Synthetic follow-up',requested_outputs:['analysis']},_meta:{botmuxTrustedCaller:{...caller,turnId:'om_follow_'+name}}}];
  const child=spawn(process.execPath,[resolve('src/mcp/server.js')],{env:fakeBot.env({BOTMUX_PLUGIN_HOME:pluginHome,BOTMUX_SESSION_ID:'synth_'+name,FAKE_BOTMUX_APP_ID:'cli_synth',KSHER_AGENT_DATA_MCP_ENV_FILE:envFile,DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_RUN_QUERY_ENDPOINT:`http://127.0.0.1:${svc.address().port}/run`,FAKE_BOTMUX_LOG:log}),stdio:['pipe','pipe','pipe']});let buffer='',stderr='';const pending=new Map();child.stdout.on('data',b=>{buffer+=b;for(;;){const at=buffer.indexOf('\n');if(at<0)break;const line=buffer.slice(0,at);buffer=buffer.slice(at+1);if(!line.trim())continue;const reply=JSON.parse(line);pending.get(reply.id)?.(reply);pending.delete(reply.id);}});child.stderr.on('data',b=>stderr+=b);const ended=new Promise((r,j)=>{child.on('error',j);child.on('close',code=>code===0?r():j(new Error('synthetic server failed')));});const replies=[];
  for(const [i,params]of requests.entries()){const answer=new Promise((r,j)=>{const timer=setTimeout(()=>j(new Error('synthetic RPC timeout')),20000);pending.set(i+1,value=>{clearTimeout(timer);r(value);});});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:i+1,method:'tools/call',params})+'\n');replies.push(await answer);}
  child.stdin.end();await ended;assert(!stderr);
  return replies.map(r=>JSON.parse(r.result.content[0].text));
 }
 const normal=await runScenario('normal');assert.equal(normal[1].analysis.storage.status,'available');assert.equal(normal[1].analysis.storage.can_continue,true);assert.equal(normal[2].status,'delivered',JSON.stringify(normal[2]));
 const callsBefore=modelCalls;const limited=await runScenario('quota',1024);assert.equal(limited[1].analysis.storage.status,'unavailable');assert.equal(limited[1].analysis.storage.error_code,'result_store_result_too_large');assert.equal(limited[2].error_code,'followup_result_unavailable');assert.equal(modelCalls,callsBefore+1);
 const sends=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.args[0]==='send');assert.equal(sends.length,3,'one initial send per query plus the explicit successful follow-up');
 assert(!JSON.stringify(limited).includes('SYNTHETIC_PRIVATE_PADDING'));assert(!JSON.stringify(limited).includes('SYNTHETIC_CONFIG_NOT_IN_TRANSFER'));
 await new Promise(r=>svc.close(r));
 console.log('result transfer passed: >6MiB input, private file fallback and cleanup, exact cache restart/touch, real worker/artifacts, quota failure receipts, no repeated generation or delivery');
}finally{server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(home,{recursive:true,force:true});}
