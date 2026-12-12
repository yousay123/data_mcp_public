import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=mkdtempSync(join(tmpdir(),'service-boundary-'));
const entry=process.env.DATA_MCP_TEST_SERVER_ENTRY || fileURLToPath(new URL('../src/mcp/server.js',import.meta.url));
const privateMarker='PRIVATE_TRANSPORT_CANARY';
const envFile=join(root,'host.env');writeFileSync(envFile,'',{mode:0o600});
let diagnosticResponse;
const service=createServer((req,res)=>{
  req.resume();req.once('end',()=>{
    res.writeHead(200,{'content-type':'application/json'});
    if(req.url==='/cut') {res.write('{"status":"');setTimeout(()=>res.destroy(),10);}
    else if(req.url==='/diagnostics')res.end(JSON.stringify(diagnosticResponse));
    else if(req.url.startsWith('/unsafe/'))res.end(JSON.stringify({status:'validation_error',issues:[{code:req.url.slice('/unsafe/'.length),severity:'error',message:privateMarker,suggested_action:privateMarker}]}));
    else if(req.url==='/partition')res.end(JSON.stringify({status:'validation_error',issues:[{code:'missing_partition_filter',severity:'error',message:'unit.events 必须带分区过滤条件：unit_day',suggested_action:'补齐 unit_day 条件'}]}));
    else res.end(JSON.stringify({status:'success',normalized_sql:'SELECT 1',tables:[],columns:[]}));
  });
});
await new Promise(resolve=>service.listen(0,'127.0.0.1',resolve));
async function call(config, callerOverrides={}, sql='SELECT 1') {
  const child=spawn(process.execPath,[entry],{env:{...process.env,
    BOTMUX_PLUGIN_HOME:root,BOTMUX_SESSION_ID:'transport_unit_session',DATA_MCP_MODEL_MODE:'dual',
    KSHER_AGENT_DATA_MCP_ENV_FILE:envFile,...config},stdio:['pipe','pipe','pipe']});
  const closed=new Promise(resolve=>child.once('close',resolve));
  child.stderr.resume();let buffer='',timer;
  try {
    return await new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(Error('service_response_did_not_settle')),2000);
      child.once('error',()=>reject(Error('server_start_failed')));
      child.once('close',()=>reject(Error('server_exited_without_reply')));
      child.stdout.on('data',bytes=>{buffer+=bytes;const at=buffer.indexOf('\n');if(at>=0){
        const message=JSON.parse(buffer.slice(0,at));resolve(JSON.parse(message.result.content[0].text));
      }});
      child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'validate_sql_for_user',
        arguments:{sql,datasource:'tchouse-c'},_meta:{botmuxTrustedCaller:{senderType:'user',
          requestUserOpenId:'ou_unit',requestUserUnionId:'on_unit',requestLarkAppId:'cli_unit',turnId:'om_unit',...callerOverrides}}}})+'\n');
    });
  } finally {clearTimeout(timer);child.kill('SIGKILL');await closed;}
}
try {
  const url=`http://127.0.0.1:${service.address().port}`;
  const good=await call({DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/good'});
  assert.equal(good.status,'success');
  const partial=await call({DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/cut'});
  assert.equal(partial.error_code,'data_mcp_service_unreachable');
  for(const code of ['permission_denied','sql_error','parse_error','datasource_error','datasource_unreachable','datasource_timeout','resource_limit_exceeded','internal_error']){
    const unsafe=await call({DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/unsafe/'+code});
    assert.equal(unsafe.error_code,code);assert(!JSON.stringify(unsafe).includes(privateMarker));
  }
  const partition=await call({DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/partition'});
  assert(partition.issues[0].message.includes('unit_day'),'safe partition metadata remains available for SQL repair');
  const missing=await call({DATA_MCP_SERVICE_SOCKET_PATH:join(root,privateMarker+'.sock')});
  assert.equal(missing.error_code,'data_mcp_service_unreachable');
  assert(!JSON.stringify(missing).includes(privateMarker),'raw transport paths must not enter orchestration');
  const probeId=`metadata_probe_query_${'cd'.repeat(16)}`;
  for(const mode of ['single','dual','receipt-only']){
    for(const [code,name,retryable] of [
      ['sql_error','NO_COMMON_TYPE',false],
      ['resource_limit_exceeded','MEMORY_LIMIT_EXCEEDED',false],
      ['resource_limit_exceeded','TOO_MANY_SIMULTANEOUS_QUERIES',true],
      ['datasource_unreachable',undefined,true],
      ['datasource_timeout',undefined,true],
      ['datasource_error','invalid name',false],
    ]){
      diagnosticResponse={status:'validation_error',rows:[privateMarker],tables:[privateMarker],issues:[{
        code,severity:'error',message:privateMarker,suggested_action:privateMarker,
        failure_stage:'query_access_probe',probe_query_id:probeId,http_status:500,
        ck_error_code:386,ck_error_name:name,retryable,elapsed_ms:125,
        masked_message:'Unknown identifier synthetic_field compared with SYNTHETIC_PRIVATE_UNQUOTED 中文值 73.25',
        _probe_audit:{response_body:privateMarker},
      }]};
      const result=await call({DATA_MCP_MODEL_MODE:mode==='single'?'single':'dual',
        DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/diagnostics'},
      mode==='receipt-only'?{hostCapabilities:['result_delivery_receipt_only_v1']}:{});
      if(mode==='receipt-only'){
        if(name==='invalid name')assert.deepEqual(result,{status:'validation_error'});
        else {
          assert.deepEqual(result.issue_codes,[code]);assert.equal(result.ck_error_code,386);
          assert.equal(result.ck_error_name,name);assert.equal(result.retryable,retryable);
          assert(!Object.hasOwn(result,'issues'));assert(!Object.hasOwn(result,'probe_query_id'));
          assert(!result.masked_message.includes('SYNTHETIC_PRIVATE_UNQUOTED'));
        }
        assert(!JSON.stringify(result).includes(privateMarker));
        continue;
      }
      assert.equal(result.error_code,code);
      assert.equal(result.issues[0].probe_query_id,probeId);
      assert.equal(result.issues[0].ck_error_code,386);
      assert.equal(result.issues[0].retryable,retryable);
      assert.equal(result.issues[0].elapsed_ms,125);
      assert.equal(result.issues[0].ck_error_name,name==='invalid name'?undefined:name);
      if(mode==='single')assert.equal(typeof result.issues[0].masked_message,'string');
      else assert(!Object.hasOwn(result.issues[0],'masked_message'),'dual without protected delivery must not expose lexical text');
      assert(!JSON.stringify(result).includes(privateMarker));
    }
    diagnosticResponse={status:'validation_error',issues:[
      {code:'unknown_table',severity:'error',message:privateMarker},
      {code:'datasource_error',severity:'error',message:privateMarker,probe_query_id:probeId},
    ]};
    const multiple=await call({DATA_MCP_MODEL_MODE:mode==='single'?'single':'dual',
      DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/diagnostics'},
    mode==='receipt-only'?{hostCapabilities:['result_delivery_receipt_only_v1']}:{});
    if(mode==='receipt-only')assert.deepEqual(multiple,{status:'validation_error'});
    else {assert.equal(multiple.error_code,'sql_validation_failed');assert.equal(multiple.issues.length,2);}
    for(const known of [true,false]){
      diagnosticResponse={status:'validation_error',issues:Array.from({length:25},()=>({
        code:known?'sql_error':'unknown_table',severity:'error',message:privateMarker,
        ...(known?{ck_error_name:'NO_COMMON_TYPE'}:{}),
      }))};
      const truncated=await call({DATA_MCP_MODEL_MODE:mode==='single'?'single':'dual',
        DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/diagnostics'},
      mode==='receipt-only'?{hostCapabilities:['result_delivery_receipt_only_v1']}:{});
      if(mode==='receipt-only'){
        if(known){assert.deepEqual(truncated.issue_codes,['sql_error']);assert(!truncated.issues);}
        else assert.deepEqual(truncated,{status:'validation_error'});
      }else{
        assert.equal(truncated.error_code,'sql_validation_failed');
        assert.equal(truncated.issues.length,20);
        assert.equal(truncated.omitted_issue_count,5);
      }
      if(mode==='receipt-only')assert(!JSON.stringify(truncated).includes(privateMarker));
    }
  }
  diagnosticResponse={status:'validation_error',issues:[{code:'sql_error',ck_error_name:'NO_COMMON_TYPE',ck_error_code:386,retryable:false,
    masked_message:'String Float64 Decimal synthetic_identifier'}]};
  const legacyDual=await call({DATA_MCP_MODEL_MODE:'dual',DATA_MCP_RESULT_DELIVERY_READ_POLICY:'legacy',
    DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/diagnostics'});
  assert.equal(legacyDual.issues[0].ck_error_name,'NO_COMMON_TYPE');
  assert(!Object.hasOwn(legacyDual.issues[0],'masked_message'),'dual legacy policy must not expose lexical text');
  const receiptConfig={DATA_MCP_MODEL_MODE:'dual',DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/diagnostics'};
  const protectedCaller={hostCapabilities:['result_delivery_receipt_only_v1']};
  diagnosticResponse={status:'validation_error',issues:[{code:'sql_error',ck_error_name:'NO_COMMON_TYPE',ck_error_code:386,retryable:false}]};
  const canonical=await call(receiptConfig,protectedCaller);
  for(const encoded of ['$%&#:;<=@*+,-/(): while executing String.',
    'String Float64 Decimal UInt64 cast sum count Date Tuple','Unknown identifier SYNTH_DICT_B']){
    diagnosticResponse={status:'validation_error',issues:[{code:'sql_error',ck_error_name:'NO_COMMON_TYPE',ck_error_code:386,retryable:false,
      masked_message:encoded,message:encoded,suggested_action:encoded,_probe_audit:{response_body:encoded}}]};
    const protectedResult=await call(receiptConfig,protectedCaller,'SELECT 1 AS SYNTH_DICT_A,2 AS SYNTH_DICT_B');
    assert.deepEqual(protectedResult,canonical,'upstream words and submitted aliases cannot choose protected summary text');
  }
  diagnosticResponse={status:'validation_error',issues:[{code:'sql_error',severity:'error',
    probe_query_id:probeId,ck_error_name:'NO_COMMON_TYPE',message:privateMarker}]};
  const denied=await call({DATA_MCP_MODEL_MODE:'dual',DATA_MCP_SERVICE_SOCKET_PATH:'disabled',
    DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/diagnostics'},{senderType:'bot'});
  assert(!JSON.stringify(denied).includes(probeId),'untrusted bots must not receive probe diagnostics');
  console.log('service RPC boundary: successful response, partial-body disconnect and safe transport errors passed');
} finally {service.closeAllConnections();await new Promise(resolve=>service.close(resolve));rmSync(root,{recursive:true,force:true});}
