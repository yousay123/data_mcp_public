import { UNREQUESTED_CHART_INSTRUCTION } from '../src/result-agent/native-cli.js';
import { safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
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
let mode='good', calls=0, queryCalls=0, syntaxCalls=0, contentCalls=0;
const source={status:'success',query_id:'q_numeric',row_count:2,truncated:false,
 columns:[{name:'date',type:'Date'},{name:'amount',type:'Decimal(20,2)'},{name:'private',type:'String'}],
 rows:[{date:'2001-01-01',amount:'2.10',private:sentinel},{date:'2001-01-02',amount:'3.20',private:sentinel}],
 result_context:canonicalContext([{name:'date',type:'Date'},{name:'amount',type:'Decimal(20,2)'},{name:'private',type:'String'}])};
const server=createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk;
 res.setHeader('content-type','application/json');
 if(req.url==='/query'){queryCalls++;res.end(JSON.stringify(source));return;}
 if(req.url==='/tokenize'){res.end(JSON.stringify({count:100,max_model_len:262144}));return;}
 if(req.url==='/v1/chat/completions'){
  const repair=JSON.parse(body);assert.equal(repair.tools,undefined);
  const info=JSON.parse(repair.messages.at(-1).content);
  if(Array.isArray(info.feedback)){
   contentCalls++;assert(info.envelope.rows.length===2);
   assert(repair.messages[0].content.includes(UNREQUESTED_CHART_INSTRUCTION),'numeric revision retains the existing chart-intent instruction');
   assert(info.feedback.every(item=>Object.keys(item).every(key=>['code','factId'].includes(key))));
   assert(!JSON.stringify(info.feedback).includes(sentinel));
   if(mode==='content_fail'){res.writeHead(503);res.end('{}');return;}
   if(mode==='content_timeout')return;
   let revised=info.candidate;
   if(mode==='content_ok'){const next=JSON.parse(revised);next.facts.total.expression.op='sum';revised=JSON.stringify(next);}
   res.end(JSON.stringify({choices:[{message:{content:revised},finish_reason:'stop'}]}));return;
  }
  syntaxCalls++;assert(info.offset===null || Number.isSafeInteger(info.offset));
  const corrected=mode==='syntax_ok'?info.candidate.slice(0,-1):info.candidate;
  res.end(JSON.stringify({choices:[{message:{content:corrected},finish_reason:'stop'}]}));return;
 }
 calls++;
 const request=JSON.parse(body);
 assert(request.prompt.includes('Write the final quantitative candidate JSON'));
 assert(!request.prompt.includes('generate the final user-facing Markdown as reply.md'));
 assert(!request.prompt.includes('Final reply is user-facing Markdown.'));
 const candidate={schema_version:1,markdown:'结果如下。\n{{fact:total}}\n{{table:detail}}',
  facts:{total:{expression:{op:'sum',column:'amount',input:{op:'source'}}}},
  tables:{detail:{expression:{op:'source'},columns:['date','amount']}}};
 if(['content_ok','content_fail','content_timeout'].includes(mode))candidate.facts.total.expression.op='unsupported_synthetic';
 if(mode==='single_ref')candidate.markdown=candidate.markdown.replaceAll('{{','{').replaceAll('}}','}');
 if(mode==='invalid_numeral'||mode==='partial')candidate.markdown='安全的摘要。错误数字999.99。外链 [打开](https://outside.invalid/path?note=ok)。'+candidate.markdown;
 if(mode==='fail'){candidate.facts={};candidate.tables={};candidate.markdown='{{fact:missing}}';}
 if(mode==='qualitative'){candidate.facts={};candidate.tables={};candidate.markdown='坏引用 [打开](https://outside.invalid/path?x=999\n\n可能与结算节奏有关。1月范围需要确认。请核实口径。';}
 const draft=mode==='empty'?'':mode==='markdown'?'请核实口径。999.99。':mode==='syntax_ok'?JSON.stringify(candidate)+'}':mode==='broken'?' {"markdown":':mode==='fenced'?'```json\n'+JSON.stringify(candidate)+'\n```':JSON.stringify(candidate);
 res.end(JSON.stringify(mode==='cli_crash'?{fail:true}:{markdown:'Prepared reply file.',replyFile:draft}));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;
writeFileSync(envfile,[`DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${port}/v1/chat/completions`,
 `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${port}/tokenize`,
 'DATA_MCP_RESULT_MODEL_REQUEST_TIMEOUT_MS=1000',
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
 for(mode of ['good','content_ok','content_fail','content_timeout','syntax_ok','single_ref','invalid_numeral','partial','qualitative','fail','markdown','broken','fenced','empty','cli_crash']){
  calls=0;syntaxCalls=0;contentCalls=0;const before=queryCalls;const result=await run();
  const visible=JSON.stringify(result.result.content);
  assert(!visible.includes(sentinel));assert(!visible.includes('5.30'));assert(!visible.includes(root));
  const delivery=result.result._meta?.botmuxHostDelivery;
  assert(delivery,'failure or result must be handed to the existing user-visible host path');
  if(mode==='cli_crash'){
   assert(delivery.markdown.includes('错误编号'));assert(!delivery.markdown.includes('5.30'));
  }else if(mode==='content_fail'||mode==='content_timeout'){
   assert(delivery.markdown.includes('部分数字未能核验，已省略'));assert(!delivery.markdown.includes('5.30'));
   assert(delivery.markdown.includes('2.10'));assert(!delivery.markdown.includes('错误编号'));
  }else if(mode==='fail'){
   assert(delivery.markdown.includes('部分数字未能核验，已省略'));assert(!delivery.markdown.includes('2.10'));assert(!delivery.markdown.includes('（未核验）'));assert(!delivery.markdown.includes('999'));
  }else if(mode==='broken'||mode==='empty'){
   assert(delivery.markdown.includes('分析部分未能通过核验'));assert(delivery.markdown.includes('2.10'));
  }else if(mode==='markdown'){
   assert(delivery.markdown.includes('请核实口径'));assert(!delivery.markdown.includes('999'));
  }else if(mode==='qualitative'){
   assert(delivery.markdown.includes('可能与结算节奏有关'));assert(delivery.markdown.includes('请核实口径'));assert(delivery.markdown.includes('1月'));assert(!delivery.markdown.includes('numeric_verification'));
  }else{
   assert(delivery.markdown.includes('5.30'));assert(!delivery.markdown.includes('999'));assert(!delivery.markdown.includes('outside.invalid'));
   if(mode==='partial')assert(delivery.markdown.includes('安全的摘要'));

  }
  if(mode==='single_ref')assert(!/\{(?:fact|table|chart):/.test(delivery.markdown),'single-brace references must not reach the user');
  assert.equal(queryCalls-before,1,'repair must not requery');
  assert.equal(calls,1,'exactly one native draft');
  assert.equal(syntaxCalls,['broken','syntax_ok'].includes(mode)?1:0,'only malformed JSON gets one syntax request');
  assert.equal(contentCalls,['content_ok','content_fail','content_timeout','invalid_numeral','partial','fail','markdown'].includes(mode)?1:0,'only omitted numeric drafts receive one protected content request');
 }
 mode='good';calls=0;const before=queryCalls;
 const continued=await run('continue_query_result_for_user');
 assert(continued.result._meta.botmuxHostDelivery.markdown.includes('5.30'));
 assert.equal(queryCalls,before,'follow-up verifies its locked source without new SQL');
 const audits=join(home,'active-results-v1','audit.jsonl');
 assert(existsSync(audits),'host audit must be persisted');
 if(existsSync(audits)){
  const text=readFileSync(audits,'utf8');assert(!text.includes(sentinel));assert(!text.includes('amount 合计'));
  const traces=text.trim().split('\n').map(JSON.parse).filter(e=>e.numeric_verification?.numericDrafts?.length).map(e=>e.numeric_verification);
  assert(traces.length,'numeric draft diagnostics must persist into the host audit');
  assert(traces.some(e=>e.numericSourceAudit?.count>0),'source summaries must persist through the actual worker/server/store path');
  assert(traces.some(e=>e.numericOmittedCount>0),'omission counts must persist without original values');
  assert(traces.filter(e=>e.numericSourceAudit).every(e=>
   Object.keys(e.numericSourceAudit).sort().join(',')==='count,hash,kinds'
   && /^[a-f0-9]{64}$/.test(e.numericSourceAudit.hash)
   && e.numericSourceAudit.kinds.every(kind=>['source','fact','table','chart'].includes(kind))));
  assert(traces.some(e=>e.numericContentRepairs===1&&e.numericOmittedBeforeRepair===1&&e.numericOmittedAfterRepair===0),'successful revision counts persist to audit');
  assert(traces.some(e=>e.numericContentRepairs===1&&e.numericOmittedBeforeRepair===e.numericOmittedAfterRepair&&e.numericDrafts.some(d=>d.stage==='repair'&&d.status==='failed')),'failed revision retains first-draft audit');
  assert(traces.some(e=>e.numericStatus==='failed'&&e.numericDrafts[0]?.reasons.some(r=>r.code==='inference_failed')),'CLI failure must retain unavailable-draft diagnostics in actual runtime/store');
  assert(traces.some(e=>e.numericDrafts.some(d=>d.reasons.some(r=>r.code==='invalid_candidate'))));
  assert(traces.some(e=>e.numericDrafts.some(d=>d.reasons.some(r=>r.code==='unbound_quantitative_text'))));
  assert(!JSON.stringify(traces).includes('private'));assert(!JSON.stringify(traces).includes('5.30'));

 }
 const safe=safeQuantitativeAudit({numericStatus:'failed',numericDrafts:[{stage:'initial',format:'json',status:'repair',id:sentinel,reasons:[{kind:'fact',code:'unsupported_or_invalid_definition',id:sentinel},{kind:'narrative',code:sentinel}]}]});
 assert(!JSON.stringify(safe).includes(sentinel));assert.equal(safe.numericDrafts[0].reasons.length,1);
 assert.equal(safeQuantitativeAudit({numericStatus:'failed',numericDrafts:[{stage:sentinel,format:'json',status:'repair'}]}).numericDrafts.length,0);
 assert.equal(safeQuantitativeAudit({numericStatus:'failed',numericDrafts:Array(30).fill(safe.numericDrafts[0])}).numericDrafts.length,4);
 const sourceAudit=safeQuantitativeAudit({numericStatus:'verified',numericSourceAudit:{kinds:['fact',sentinel],count:1,hash:'a'.repeat(64),text:sentinel}});
 assert.deepEqual(sourceAudit.numericSourceAudit,{kinds:['fact'],count:1,hash:'a'.repeat(64)});
 assert(!JSON.stringify(sourceAudit).includes(sentinel));
 assert(!safeQuantitativeAudit({numericStatus:'verified',numericSourceAudit:{kinds:['fact'],count:1,hash:sentinel}}).numericSourceAudit);
 console.log('numeric MCP: single native draft, one protected numeric revision, first-draft fallback, no extra SQL and receipt/audit isolation passed');
}finally{await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});}
