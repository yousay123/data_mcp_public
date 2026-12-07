import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { handleClaudeInference } from '../src/result-agent/claude-provider.js';
import { createNativeTiming } from '../src/result-agent/native-timing.js';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
let mode;
const upstream=createServer(async(req,res)=>{
 req.resume();await new Promise(resolve=>req.on('end',resolve));
 if(['auth_stall','forbidden_stall','auth_reset','forbidden_reset','bad_request_stall'].includes(mode)){res.writeHead(mode.startsWith('forbidden')?403:mode==='bad_request_stall'?400:401,{'content-type':'application/json'});res.flushHeaders();if(mode.endsWith('reset'))setTimeout(()=>res.destroy(),5);return;}
 if(mode==='hang')return;
 if(mode==='bad_stream'){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: not-json\n\n');return;}
 if(mode==='stream_reset'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{index:0,delta:{content:'synthetic'}}]})+'\n\n');setTimeout(()=>res.destroy(),5);return;}
 res.writeHead(mode==='auth'?401:503,{'content-type':'application/json'});
 res.end('{"error":{"message":"SYNTHETIC_PROVIDER_PRIVATE_ECHO"}}');
});
await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
const requests=new Set(),finishers=new Set();
try {
 for(const item of [
  {mode:'fail',protected:true,expected:'result_agent_model_request_failed'},
  {mode:'fail',protected:false,expected:undefined},
  {mode:'stream_reset',protected:true,expected:'result_agent_model_request_failed'},
  {mode:'stream_reset',protected:false,expected:'result_agent_claude_provider_invalid'},
  {mode:'bad_stream',protected:true,expected:'result_agent_claude_provider_invalid'},
  {mode:'bad_stream',protected:false,expected:'result_agent_claude_provider_invalid'},
  {mode:'auth_stall',protected:true,expected:'result_agent_http_401'},
  {mode:'forbidden_stall',protected:true,expected:'result_agent_http_403'},
  {mode:'auth_reset',protected:true,expected:'result_agent_http_401'},
  {mode:'forbidden_reset',protected:true,expected:'result_agent_http_403'},
  {mode:'bad_request_stall',protected:true,expected:'result_agent_http_400'},
  {mode:'auth',protected:true,expected:'result_agent_http_401'},
  {mode:'hang',protected:true,expected:'result_agent_model_request_timeout'},
  {mode:'hang',protected:false,expected:'result_agent_timeout'},
  {mode:'hang',protected:true,overall:true,expected:'result_agent_timeout'},
 ]) {
  mode=item.mode;const failures=[];
  const realNow=Date.now;
  // Real timers advance while the wall clock stays just before the deadline.
  // This deterministically exercises timer early-fire classification.
  if(item.overall){const frozen=Date.now();Date.now=()=>frozen;}
  const gateway=createServer(async(req,res)=>{
   req.resume();await new Promise(resolve=>req.on('end',resolve));
   await handleClaudeInference({model:'synthetic',stream:true,max_tokens:64,messages:[{role:'user',content:'synthetic'}]},res,{
    config:{model:'synthetic',endpoint:new URL(`http://127.0.0.1:${upstream.address().port}/model`),deadlineMs:Date.now()+(item.overall?35:2000),requestTimeoutMs:(item.mode==='hang'||item.mode.endsWith('stall'))&&!item.overall?35:1000},
    recoverableFailures:item.protected,runtimeConfig:{value:()=>undefined},check(){},audit:{},timing:createNativeTiming(),requests,finishers,
    fail:error=>failures.push(error.message),
   });
  });
  await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));
  try {
   const response=await fetch(`http://127.0.0.1:${gateway.address().port}`,{method:'POST',body:'{}',signal:AbortSignal.timeout(3000)});
   assert(!(await response.text()).includes('SYNTHETIC_PROVIDER_PRIVATE_ECHO'));
   assert.equal(failures[0],item.expected);
  } finally {Date.now=realNow;gateway.closeAllConnections();await new Promise(resolve=>gateway.close(resolve));}
 }
 console.log('numeric provider classification: protected request failure/timeout, unchanged ordinary mode, auth and absolute deadline do not become recoverable model failures passed');
} finally {
 for(const finish of finishers)finish();for(const request of requests)request.destroy();upstream.closeAllConnections();
 await new Promise(resolve=>upstream.close(resolve));
}
