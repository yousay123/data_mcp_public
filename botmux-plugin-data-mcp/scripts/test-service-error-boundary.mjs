import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=mkdtempSync(join(tmpdir(),'service-boundary-'));
const entry=fileURLToPath(new URL('../src/mcp/server.js',import.meta.url));
const privateMarker='PRIVATE_TRANSPORT_CANARY';
const envFile=join(root,'host.env');writeFileSync(envFile,'',{mode:0o600});
const service=createServer((req,res)=>{
  req.resume();req.once('end',()=>{
    res.writeHead(200,{'content-type':'application/json'});
    if(req.url==='/cut') {res.write('{"status":"');setTimeout(()=>res.destroy(),10);}
    else if(req.url.startsWith('/unsafe/'))res.end(JSON.stringify({status:'validation_error',issues:[{code:req.url.slice('/unsafe/'.length),severity:'error',message:privateMarker,suggested_action:privateMarker}]}));
    else if(req.url==='/partition')res.end(JSON.stringify({status:'validation_error',issues:[{code:'missing_partition_filter',severity:'error',message:'unit.events 必须带分区过滤条件：unit_day',suggested_action:'补齐 unit_day 条件'}]}));
    else res.end(JSON.stringify({status:'success',normalized_sql:'SELECT 1',tables:[],columns:[]}));
  });
});
await new Promise(resolve=>service.listen(0,'127.0.0.1',resolve));
async function call(config) {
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
        arguments:{sql:'SELECT 1',datasource:'tchouse-c'},_meta:{botmuxTrustedCaller:{senderType:'user',
          requestUserOpenId:'ou_unit',requestUserUnionId:'on_unit',requestLarkAppId:'cli_unit',turnId:'om_unit'}}}})+'\n');
    });
  } finally {clearTimeout(timer);child.kill('SIGKILL');await closed;}
}
try {
  const url=`http://127.0.0.1:${service.address().port}`;
  const good=await call({DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/good'});
  assert.equal(good.status,'success');
  const partial=await call({DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/cut'});
  assert.equal(partial.error_code,'data_mcp_service_unreachable');
  for(const code of ['permission_denied','sql_error','parse_error','datasource_error','internal_error']){
    const unsafe=await call({DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/unsafe/'+code});
    assert.equal(unsafe.error_code,code);assert(!JSON.stringify(unsafe).includes(privateMarker));
  }
  const partition=await call({DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_VALIDATE_SQL_ENDPOINT:url+'/partition'});
  assert(partition.issues[0].message.includes('unit_day'),'safe partition metadata remains available for SQL repair');
  const missing=await call({DATA_MCP_SERVICE_SOCKET_PATH:join(root,privateMarker+'.sock')});
  assert.equal(missing.error_code,'data_mcp_service_unreachable');
  assert(!JSON.stringify(missing).includes(privateMarker),'raw transport paths must not enter orchestration');
  console.log('service RPC boundary: successful response, partial-body disconnect and safe transport errors passed');
} finally {service.closeAllConnections();await new Promise(resolve=>service.close(resolve));rmSync(root,{recursive:true,force:true});}
