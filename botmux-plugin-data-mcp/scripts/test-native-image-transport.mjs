import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';
import { createImageHistory } from '../src/result-agent/image-history.js';

// Synthetic protocol blocks: failed requests remain retryable, changed images
// remain viewable, and only known image slots (not arguments/text) are compacted.
for (const kind of ['responses', 'chat']) {
  const history = createImageHistory();
  const part = kind === 'responses' ? { type: 'input_image', image_url: 'data:image/png;base64,c3ludGhldGlj' }
    : { type: 'image_url', image_url: { url: 'data:image/png;base64,c3ludGhldGlj' } };
  const payload = kind === 'responses' ? { input: [{ type: 'function_call_output', call_id: 'synthetic', output: [part] }] }
    : { messages: [{ role: 'user', content: [part] }] };
  const original = structuredClone(payload);
  history.prepare(payload); // No completed response: a retry must retain the image.
  const first = history.prepare(payload);
  assert.deepEqual(first.payload, payload);
  first.completed();
  const next = history.prepare(payload).payload;
  assert(!JSON.stringify(next).includes('base64,'));
  assert.match(JSON.stringify(next), /已查看/);
  assert.deepEqual(payload, original);
  assert.deepEqual(createImageHistory().prepare(payload).payload, payload, 'viewed state is task-local');
  const changed = JSON.parse(JSON.stringify(payload).replace('c3ludGhldGlj', 'Y2hhbmdlZA=='));
  assert.deepEqual(history.prepare(changed).payload, changed, 'new image bytes must remain viewable');
  const opaque = { input: [{ type: 'function_call', arguments: JSON.stringify(part) },
    { type: 'unknown', content: [part] }, { type: 'message', role: 'assistant', content: 'Observation retained.' }],
    unknown: part };
  assert.deepEqual(history.prepare(opaque).payload, opaque, 'unknown shapes and conclusions pass through');
}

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
      if(calls===3){
        if(scenario==='http-rejected'){
          assert.deepEqual(payload.input,[{type:'function_call_output',call_id:'private-image-call',output:[{type:'input_image',image_url:image}]}],
            'a rejected image request must remain retryable with the original image');
          stream(res,[['response.completed',{}]]);
          return;
        }
        const historical = payload.input[0];
        const content = scenario==='message' ? historical.content : historical.output;
        assert.equal(content.length,1);
        assert.equal(content[0].type,'input_text','the next request must replace the viewed image with a text placeholder');
        assert.match(content[0].text,/已查看/);
        assert.deepEqual(payload.input.slice(1),[{role:'assistant',content:'Observed a synthetic red dot.'},
          {role:'user',content:'Continue the explanation.'}]);
        assert(!JSON.stringify(payload).includes(image));
        stream(res,[['response.completed',{}]]);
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
  const input=scenario==='message'?[{type:'message',role:'user',content:[part]}]:[{type:'function_call_output',call_id:'private-image-call',output:scenario==='view-failed'?'Unable to read image. PRIVATE_PATH':[part]}];
  await request(input);
  if(['tool-output','message'].includes(scenario))await request([...input,
   {role:'assistant',content:'Observed a synthetic red dot.'},{role:'user',content:'Continue the explanation.'}]);
  if(scenario==='http-rejected')await request(input);
  send({method:'item/completed',params:{item:{type:'agentMessage',text:'Done.'}}});
  send({method:'turn/completed',params:{turn:{status:'completed'}}});
 } catch {send({method:'turn/completed',params:{turn:{status:'failed'}}});}
});`,{mode:0o700});
    const result=await runNativeResultTask({pluginHome:join(root,scenario),taskId:randomUUID(),
      config:{endpoint:new URL(`http://127.0.0.1:${server.address().port}/configured-path`),model:'fixture',deadlineMs:Date.now()+10000},
      envelope:{manifest:{row_count:0,columns:[]},rows:[]},question:'Inspect an image with ordinary tools.',outputs:['analysis'],
      runtimeConfig:{value:key=>key==='DATA_MCP_RESULT_CLI_BIN'?cli:undefined},validateNarrative:value=>assert.equal(value,'Done.')});
    assert.ifError(serverFailure);assert.equal(calls,['tool-output','message','http-rejected'].includes(scenario)?3:2);
    const audit=result.audit;
    assert.equal(audit.nativeImageToolRequestedCount,1);
    assert.equal(audit.nativeImageViewEventCount,scenario==='view-failed'?0:1);
    const imageRequests=scenario==='view-failed'?0:scenario==='http-rejected'?2:1;
    assert.equal(audit.nativeProviderImageRequestCount,imageRequests);
    assert.equal(audit.nativeProviderImagePartCount,imageRequests);
    assert.equal(audit.nativeProviderImageDispatchedCount,imageRequests);
    assert.equal(audit.nativeProviderImageCompletedCount,['tool-output','message','http-rejected'].includes(scenario)?1:0);
    assert.equal(audit.nativeProviderImageFailedCount,['http-rejected','stream-failed'].includes(scenario)?1:0);
    assert.equal(audit.nativeProviderImageUnconfirmedCount,scenario==='interrupted'?1:0);
    assert.equal(audit.nativeProviderImageInFlightCount,0);
    assert(!/PRIVATE|base64|fixture-view|private-image-call/u.test(JSON.stringify(audit)));
    if(scenario==='http-rejected')assert.equal(audit.providerErrorCategory,'invalid_parameter');
    console.log('native image transport passed: '+scenario);
  }
} finally {server.closeAllConnections();await new Promise(yes=>server.close(yes));rmSync(root,{recursive:true,force:true});}
