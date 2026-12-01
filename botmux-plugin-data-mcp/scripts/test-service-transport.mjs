import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { requestServiceJson } from '../src/mcp/service-transport.js';

const root=mkdtempSync(join(process.platform==='win32'?tmpdir():'/tmp','dm-transport-'));
const payload={marker:'unit'},large='U'.repeat(131071);
let endedHang;
const hangClosed=new Promise(resolve=>{endedHang=resolve;});
const handler=(req,res)=>{
  let body='';req.on('data',b=>body+=b);req.once('end',()=>{
    assert.deepEqual(JSON.parse(body),payload);
    if(req.url==='/hang'){res.once('close',endedHang);return;}
    res.writeHead(req.url==='/error'?503:200,{'content-type':'application/json'});
    if(req.url==='/cut'){res.write('{');setTimeout(()=>res.destroy(),5);return;}
    res.end(req.url==='/error'?'PRIVATE_ERROR_BODY':JSON.stringify({large}));
  });
};
const http=createServer(handler);let unix;
await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
const url=`http://127.0.0.1:${http.address().port}`;
try {
  const result=await requestServiceJson({url:url+'/good',payload,timeoutMs:1000});
  assert.equal(result.ok,true);assert.equal(JSON.parse(await result.text()).large,large);
  const error=await requestServiceJson({url:url+'/error',payload,timeoutMs:1000});
  assert.equal(error.status,503);assert.equal(await error.text(),'');
  await assert.rejects(requestServiceJson({url:url+'/cut',payload,timeoutMs:1000}),e=>e.message==='data_mcp_service_transport_failed');
  let settleTimer;
  await assert.rejects(Promise.race([
    requestServiceJson({url:url+'/hang',payload,timeoutMs:30}),
    new Promise((_,reject)=>{settleTimer=setTimeout(()=>reject(Error('request did not settle within test deadline')),1000);}),
  ]),e=>e.message==='data_mcp_service_transport_timeout').finally(()=>clearTimeout(settleTimer));
  let timer;
  await Promise.race([hangClosed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout did not close socket')),1000);})]).finally(()=>clearTimeout(timer));
  if(process.platform!=='win32'){
    const socketPath=join(root,'api.sock');unix=createServer(handler);
    await new Promise(resolve=>unix.listen(socketPath,resolve));
    assert.equal((await requestServiceJson({socketPath,path:'/good',payload,timeoutMs:1000})).ok,true);
    await assert.rejects(requestServiceJson({socketPath,path:'/cut',payload,timeoutMs:1000}),/transport_failed/);
  }
  await assert.rejects(requestServiceJson({url:'not-a-url-PRIVATE',payload,timeoutMs:1000}),e=>e.message==='data_mcp_service_transport_failed');
  console.log('service transport: HTTP/Unix exact body, half response, timeout/socket cleanup and redacted failures passed');
} finally {
  http.closeAllConnections();await new Promise(resolve=>http.close(resolve));
  if(unix){unix.closeAllConnections();await new Promise(resolve=>unix.close(resolve));}
  rmSync(root,{recursive:true,force:true});
}
