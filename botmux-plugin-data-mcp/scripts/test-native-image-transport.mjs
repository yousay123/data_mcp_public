import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';

// Real native transport + fake CLI/provider. No inference, business data,
// installed configuration, real image decoder or external resource calls.
const root=mkdtempSync(join(tmpdir(),'native-image-transport-'));
const image='data:image/png;base64,PRIVATE_FIXTURE_IMAGE';
let scenario, calls, serverFailure;
const stream=(res,events)=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const [type,rest] of events)res.write(`data: ${JSON.stringify({type,...rest})}\n\n`);
  res.end();
};
const server=createServer((req,res)=>{
  let body='';req.on('data',data=>body+=data);req.on('end',()=>{
    try {
      assert.equal(req.url,'/v1/responses');
      const payload=JSON.parse(body); calls++;
      if(calls===1){
        assert.deepEqual(payload.input,[{role:'user',content:'Inspect final image.'}]);
        stream(res,[['response.output_item.done',{item:{type:'function_call',name:'view_image',call_id:'private-image-call',arguments:'PRIVATE_PATH'}}],['response.completed',{}]]);
        return;
      }
      const part={type:'input_image',image_url:image};
      const input=scenario==='message' ? [{type:'message',role:'user',content:[part]}]
        : [{type:'function_call_output',call_id:'private-image-call',output:scenario==='view-failed'?'Unable to read image. PRIVATE_PATH':[part]}];
      assert.deepEqual(payload.input,input,'protected image content must be forwarded unchanged');
      if(scenario==='http-rejected'){
        res.writeHead(400,{'content-type':'application/json'});
        res.end(JSON.stringify({error:{message:'invalid parameter PRIVATE_FIXTURE_IMAGE PRIVATE_PATH'}}));
      } else stream(res,scenario==='interrupted'?[]:[[scenario==='stream-failed'?'response.failed':'response.completed',{}]]);
    } catch(error) { serverFailure=error; res.writeHead(500);res.end('{}'); }
  });
});
await new Promise(yes=>server.listen(0,'127.0.0.1',yes));
try {
  for(scenario of ['tool-output','message','http-rejected','stream-failed','interrupted','view-failed']){
    calls=0;serverFailure=undefined;
    const cli=join(root,'fake-cli');
    writeFileSync(cli,`#!/usr/bin/env node
const readline=require('node:readline');
const args=process.argv.slice(2);
if(!args.includes('features.view_image=true'))process.exit(91);
const base=JSON.parse(args.find(x=>x.startsWith('model_providers.result_internal.base_url=')).split('=').slice(1).join('='));
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
readline.createInterface({input:process.stdin}).on('line',async line=>{
 const p=JSON.parse(line);
 if(p.id!==undefined)send({id:p.id,result:p.method==='thread/start'?{thread:{id:'fixture-thread'}}:p.method==='turn/start'?{turn:{id:'fixture-turn'}}:{}});
 if(p.method!=='turn/start')return;
 try {
  const request=async input=>{const r=await fetch(base+'/responses',{method:'POST',headers:{authorization:'Bearer '+process.env.RESULT_TASK_KEY,'content-type':'application/json'},body:JSON.stringify({model:'fixture',stream:true,input})});await r.text();};
  await request([{role:'user',content:'Inspect final image.'}]);
  const scenario=${JSON.stringify(scenario)};
  if(scenario!=='view-failed')send({method:'item/completed',params:{item:{type:'imageView',id:'fixture-view',path:'PRIVATE_PATH'}}});
  const part={type:'input_image',image_url:${JSON.stringify(image)}};
  await request(scenario==='message'?[{type:'message',role:'user',content:[part]}]:[{type:'function_call_output',call_id:'private-image-call',output:scenario==='view-failed'?'Unable to read image. PRIVATE_PATH':[part]}]);
  send({method:'item/completed',params:{item:{type:'agentMessage',text:'Done.'}}});
  send({method:'turn/completed',params:{turn:{status:'completed'}}});
 } catch {send({method:'turn/completed',params:{turn:{status:'failed'}}});}
});`,{mode:0o700});
    const result=await runNativeResultTask({pluginHome:join(root,scenario),taskId:randomUUID(),
      config:{endpoint:new URL(`http://127.0.0.1:${server.address().port}/configured-path`),model:'fixture',deadlineMs:Date.now()+10000},
      envelope:{manifest:{row_count:0,columns:[]},rows:[]},question:'Inspect an image with ordinary tools.',outputs:['analysis'],
      runtimeConfig:{value:key=>key==='DATA_MCP_RESULT_CLI_BIN'?cli:undefined},validateNarrative:value=>assert.equal(value,'Done.')});
    assert.ifError(serverFailure);assert.equal(calls,2);
    const audit=result.audit;
    assert.equal(audit.nativeImageToolRequestedCount,1);
    assert.equal(audit.nativeImageViewEventCount,scenario==='view-failed'?0:1);
    assert.equal(audit.nativeProviderImageRequestCount,scenario==='view-failed'?0:1);
    assert.equal(audit.nativeProviderImagePartCount,scenario==='view-failed'?0:1);
    assert.equal(audit.nativeProviderImageDispatchedCount,scenario==='view-failed'?0:1);
    assert.equal(audit.nativeProviderImageCompletedCount,['tool-output','message'].includes(scenario)?1:0);
    assert.equal(audit.nativeProviderImageFailedCount,['http-rejected','stream-failed'].includes(scenario)?1:0);
    assert.equal(audit.nativeProviderImageUnconfirmedCount,scenario==='interrupted'?1:0);
    assert.equal(audit.nativeProviderImageInFlightCount,0);
    assert(!/PRIVATE|base64|fixture-view|private-image-call/u.test(JSON.stringify(audit)));
    if(scenario==='http-rejected')assert.equal(audit.providerErrorCategory,'invalid_parameter');
    console.log('native image transport passed: '+scenario);
  }
} finally {server.closeAllConnections();await new Promise(yes=>server.close(yes));rmSync(root,{recursive:true,force:true});}
