import { quantitativeTestPython } from './quantitative-test-python.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeNativeCli } from './test-native-fixture.mjs';
import { installFakeBotmux } from './test-botmux-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';
if(process.env.BOTMUX_FENCED_RUN!=='1')throw new Error('fenced_runtime_required');
const plugin=dirname(dirname(fileURLToPath(import.meta.url)));
const root=mkdtempSync(join(tmpdir(),'numeric-delivery-')),home=join(root,'plugin'),envfile=join(root,'host.env');
const sentinel='SYNTHETIC_PRIVATE_NUMERIC_CANARY';
let mode='good', calls=0, queryCalls=0;
const source={status:'success',query_id:'q_numeric',row_count:2,truncated:false,
 columns:[{name:'date',type:'Date'},{name:'amount',type:'Decimal(20,2)'},{name:'private',type:'String'}],
 rows:[{date:'2001-01-01',amount:'2.10',private:sentinel},{date:'2001-01-02',amount:'3.20',private:sentinel}],
 result_context:canonicalContext([{name:'date',type:'Date'},{name:'amount',type:'Decimal(20,2)'},{name:'private',type:'String'}])};
const server=createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk;
 res.setHeader('content-type','application/json');
 if(req.url==='/query'){queryCalls++;res.end(JSON.stringify(source));return;}
 if(req.url==='/tokenize'){res.end(JSON.stringify({count:100,max_model_len:262144}));return;}
 calls++;
 const candidate={schema_version:1,markdown:'结果如下。\n{{fact:total}}\n{{table:detail}}',
  facts:{total:{expression:{op:'sum',column:'amount',input:{op:'source'}}}},
  tables:{detail:{expression:{op:'source'},columns:['date','amount']}}};
 if(mode==='repair'&&calls===1||mode==='partial')candidate.markdown='安全的摘要。错误数字999。外链 [打开](https://outside.invalid/path?note=ok)。'+candidate.markdown;
 if(mode==='fail'){candidate.facts={};candidate.tables={};candidate.markdown='999。';}
 if(mode==='qualitative'){candidate.facts={};candidate.tables={};candidate.markdown='坏引用 [打开](https://outside.invalid/path?x=999\n\n可能与结算节奏有关。1月范围需要确认。请核实口径。';}
 res.end(JSON.stringify({markdown:JSON.stringify(candidate)}));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;
writeFileSync(envfile,[`DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${port}/v1/chat/completions`,
 `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${port}/tokenize`,
 'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1','DATA_MCP_RESULT_MODEL=synthetic',
 `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${port}/controller`)}`,
 `DATA_MCP_RESULT_CLI_PYTHON=${quantitativeTestPython()}`,
 'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef'].join('\n'),{mode:0o600});
const fake=installFakeBotmux(root);
const caller={requestUserOpenId:'ou_test',requestUserUnionId:'on_test',requestLarkAppId:'cli_synthetic',senderType:'user',turnId:'om_numeric',hostCapabilities:['result_delivery_receipt_only_v1']};
async function run(name='deliver_query_result_for_user',extra={}){
 const child=spawn(process.execPath,[join(plugin,'dist/mcp/server.js')],{cwd:plugin,env:fake.env({
  BOTMUX_PLUGIN_HOME:home,KSHER_AGENT_DATA_MCP_ENV_FILE:envfile,DATA_MCP_SERVICE_SOCKET_PATH:'disabled',
  DATA_MCP_RUN_QUERY_ENDPOINT:`http://127.0.0.1:${port}/query`,DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only',
  DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID:'cli_synthetic',...extra}),stdio:['pipe','pipe','pipe']});
 let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);
 const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>{
  try{assert.equal(code,0);assert(!err.includes(sentinel));resolve(out.trim().split('\n').map(JSON.parse));}catch(e){reject(e);}})});
 child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{query_plan_id:'qplan_synthetic',sql:'SELECT fixture',question:'查看结果',requested_outputs:['analysis']},_meta:{botmuxTrustedCaller:caller}}})+'\n');
 return (await done)[0];
}
try{
 for(mode of ['good','repair','partial','qualitative','fail']){
  calls=0;const before=queryCalls;const result=await run();
  const visible=JSON.stringify(result.result.content);
  assert(!visible.includes(sentinel));assert(!visible.includes('5.30'));assert(!visible.includes(root));
  const delivery=result.result._meta?.botmuxHostDelivery;
  assert(delivery,'failure or result must be handed to the existing user-visible host path');
  if(mode==='fail'){
   assert(delivery.markdown.includes('numeric_verification'));assert(!delivery.markdown.includes('5.30'));
  }else if(mode==='qualitative'){
   assert(delivery.markdown.includes('可能与结算节奏有关'));assert(delivery.markdown.includes('请核实口径'));assert(!delivery.markdown.includes('1月'));assert(!delivery.markdown.includes('numeric_verification'));
  }else{
   assert(delivery.markdown.includes('5.30'));assert(!delivery.markdown.includes('999'));assert(!delivery.markdown.includes('outside.invalid'));
   if(mode==='partial')assert(delivery.markdown.includes('安全的摘要'));

  }
  assert.equal(queryCalls-before,1,'repair must not requery');
  assert.equal(calls,mode==='good'?1:2,'exactly one optional repair, no retry loop');
 }
 mode='good';calls=0;const before=queryCalls;
 const continued=await run('continue_query_result_for_user');
 assert(continued.result._meta.botmuxHostDelivery.markdown.includes('5.30'));
 assert.equal(queryCalls,before,'follow-up verifies its locked source without new SQL');
 const audits=join(home,'active-results-v1','audit.jsonl');
 if(existsSync(audits)){
  const text=readFileSync(audits,'utf8');assert(!text.includes(sentinel));assert(!text.includes('5.30'));assert(!text.includes('amount 合计'));
 }
 console.log('numeric MCP: original+one repair, partial/failure host cards, no extra SQL, follow-up and receipt/audit isolation passed');
}finally{await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});}
