import { COMPUTED_VALUE_PRINT_INSTRUCTION } from '../src/result-agent/verification-guide.js';
import { separateTableNotes } from '../src/result-agent/markdown-tables.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeNativeCli } from './test-native-fixture.mjs';
import { installFakeBotmux } from './test-botmux-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';
if(process.env.BOTMUX_FENCED_RUN!=='1')throw new Error('fenced_runtime_required');
// Independent synthetic table value follows the existing two-row Decimal sum.
const syntheticTable='| SYNTHETIC |\n| --- |\n| 5.30 |';
const syntheticNote='注：SYNTHETIC。';
for(const [input,expected] of [
 [syntheticTable+'\n'+syntheticNote,syntheticTable+'\n\n'+syntheticNote],
 [syntheticTable+'\r\n\r\n'+syntheticNote,syntheticTable+'\r\n\r\n'+syntheticNote],
 ...['```','~~~'].map(fence=>[fence+'markdown\n'+syntheticTable+'\n'+syntheticNote+'\n'+fence+'\n'+syntheticTable+'\n'+syntheticNote,
  fence+'markdown\n'+syntheticTable+'\n'+syntheticNote+'\n'+fence+'\n'+syntheticTable+'\n\n'+syntheticNote]),
 [syntheticTable+'\n\n'+syntheticTable+'\n'+syntheticNote,syntheticTable+'\n\n'+syntheticTable+'\n\n'+syntheticNote],
 [syntheticTable+'\n'+syntheticTable,syntheticTable+'\n'+syntheticTable],
 [syntheticTable.replaceAll('\n','\r\n')+'\r\n'+syntheticNote,syntheticTable.replaceAll('\n','\r\n')+'\r\n\r\n'+syntheticNote],
]){
 assert.equal(separateTableNotes(input),expected);
 assert.equal(separateTableNotes(expected),expected,'table-note separation is idempotent');
}
const plugin=dirname(dirname(fileURLToPath(import.meta.url)));
const root=mkdtempSync(join(tmpdir(),'numeric-delivery-')),home=join(root,'plugin'),envfile=join(root,'host.env');
const sentinel='SYNTHETIC_PRIVATE_NUMERIC_CANARY';
let mode='good',calls=0,queryCalls=0,currentGate=true,queryFailure=false;
const queryIdentities=[];
// Independent two-row decimal fixture; the script computes its sum at runtime.
const columns=[{name:'date',type:'Date'},{name:'amount',type:'Decimal(20,2)'},{name:'private',type:'String'}];
const source={status:'success',query_id:'q_numeric',row_count:2,truncated:false,columns,
 rows:[{date:'2001-01-01',amount:'2.10',private:sentinel},{date:'2001-01-02',amount:'3.20',private:sentinel}],result_context:canonicalContext(columns)};
const calculation='import json\nfrom decimal import Decimal\nfrom pathlib import Path\nr=json.loads(Path("input.json").read_text())["rows"]\ntotal=sum(Decimal(x["amount"]) for x in r)\nratio=Decimal(r[0]["amount"])/total\n';
const server=createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk;res.setHeader('content-type','application/json');
 if(req.url==='/query'){queryCalls++;queryIdentities.push(JSON.parse(body));res.end(JSON.stringify(queryFailure?{status:'error',error_code:'permission_denied',message:'SYNTHETIC_PRIVATE_QUERY_FAILURE'}:source));return;}
 if(req.url==='/tokenize'){res.end(JSON.stringify({count:100,max_model_len:262144}));return;}
 calls++;const request=JSON.parse(body);assert(request.prompt.includes('generate the final user-facing Markdown as reply.md'));
 assert(request.prompt.includes("Compute a percentage as a ratio and convert it to percent exactly once at output (either multiply by 100 or use a percent format such as {:.2%}, never both)."),"actual CLI task must carry single percentage conversion guidance with verification on or off");
 assert(request.prompt.includes("Unless the user asks otherwise, display amounts rounded to 2 decimal places while computing with full precision."),"actual CLI task must carry amount display guidance with verification on or off");
 assert(request.prompt.includes("Preserve original values, nulls, dimensions and completeness; retain full precision during computation."),"actual CLI task must preserve computation precision with verification on or off");
 if(currentGate)assert(request.prompt.includes("print percentage results with a % sign, including values saved to intermediate result files"),"actual CLI task must carry percent signs in intermediate output guidance");
 assert(request.prompt.includes("In tables, keep each cell to that column's value only (for example, a date column holds only the date); put notes such as baselines or caveats in the heading or a note below the table."),'actual CLI task must carry table-cell guidance with numeric verification on or off');
 assert(!request.prompt.includes('Write the final quantitative candidate JSON'));if(currentGate)assert(request.prompt.includes(COMPUTED_VALUE_PRINT_INSTRUCTION),'actual CLI task must carry the computed-value printing instruction');
 if(currentGate)assert(request.prompt.includes('For numbers about a specific entity or day, directly quote the values your program printed or wrote for that entity or day rather than summarizing a range from memory; when a range is needed, compute and quote its minimum and maximum for that same entity or day.'),'actual CLI task must carry entity-specific value and computed-range guidance');
 let reply='合计 5.30。结论保留。';let executionScript=calculation+'print(total)\nprint(ratio)\nprint(total/len(r))\nimport statistics\nvalues=[Decimal(x["amount"]) for x in r]\nprint(statistics.pstdev(values))\nprint((values[1]-values[0])/values[0])';
 if(mode==='computed')reply='合计 5.30。日均 2.65。标准差 0.55。环比 52.38%。结论保留。';
 if(mode==='wrong')reply='合计 0.53。结论保留。';
 if(mode==='foreign_execution')reply='合计 5.30。结论保留。';
 if(mode==='no_execution'){executionScript=undefined;reply='合计 5.30。结论保留。';}
 if(mode==='percent_bad')reply='占比 0.3962%。结论保留。';
 if(mode==='percent_good')reply='占比 39.62%。结论保留。';
 if(mode==='table')reply='| 中文表头 |\n| --- |\n| 5.30 |\n| 87654.32 |\n\n结论保留。';
 if(['file_only','retry_file'].includes(mode))executionScript=calculation+'Path("tmp/result.json").write_text(json.dumps({"total":str(total)}))\nprint("computed")';
 if(mode==='helper_table')executionScript=calculation+'import dm_analysis as dm\ntext=dm.render_reply(rows=[{"group":"Synthetic","total":str(total),"share":format(ratio*100,".2f")+"%"}])\nPath("reply.md").write_text(text)';
 if(mode==='sparse_table')reply='| 分组 | 数值 |\n| --- | --- |\n| Synthetic A | 5.30 |\n| Synthetic B | 87654.32 |\n| Synthetic C | 76543.21 |\n| 合计 | 5.30 |\n\n结论保留。';
 if(mode==='qualitative'){executionScript=undefined;reply='可能与结算节奏有关。请核实口径。';}
 if(mode==='empty')reply='';
 if(mode==='model_draft')reply='SYNTHETIC_DRAFT_ONLY 87654.32。结论保留。\n';
 if(['table_note','model_table_note'].includes(mode))reply=syntheticTable+'\n'+syntheticNote;
 if(mode==='model_table_note')reply=syntheticTable+'\n注：87654.32 | SYNTHETIC。说明保留。';
 res.end(JSON.stringify(mode==='cli_crash'?{fail:true}:{markdown:['model_draft','model_table_note'].includes(mode)?reply:'Prepared reply file.',...(['helper_table','model_draft','model_table_note'].includes(mode)?{}:{replyFile:reply}),executionScript,failedExecutionFirst:['retry_file','retry_print'].includes(mode),...(mode==='foreign_execution'?{executionTurnId:'different-synthetic-turn'}:{})}));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;
writeFileSync(envfile,[`DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${port}/v1/chat/completions`,
 `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${port}/tokenize`,
 'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1','DATA_MCP_RESULT_MODEL=synthetic',
 `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${port}/controller`)}`,
 `DATA_MCP_RESULT_CLI_PYTHON=${process.env.DATA_MCP_DIAGNOSTIC_TEST_PYTHON || 'python3'}`,'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef'].join('\n'),{mode:0o600});
const fake=installFakeBotmux(root);
const caller={requestUserOpenId:'ou_test',requestUserUnionId:'on_test',requestLarkAppId:'cli_synthetic',senderType:'user',turnId:'om_numeric',hostCapabilities:['result_delivery_receipt_only_v1']};
const replies=[];
async function run(name='deliver_query_result_for_user',gate=true,pluginHome=home,actor=caller,session='numeric-session'){
 currentGate=gate;
 const child=spawn(process.execPath,[join(plugin,'dist/mcp/server.js')],{cwd:plugin,env:fake.env({BOTMUX_PLUGIN_HOME:pluginHome,BOTMUX_SESSION_ID:session,KSHER_AGENT_DATA_MCP_ENV_FILE:envfile,
 DATA_MCP_SERVICE_SOCKET_PATH:'disabled',DATA_MCP_RUN_QUERY_ENDPOINT:`http://127.0.0.1:${port}/query`,DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only',DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID:gate?'cli_synthetic':''}),stdio:['pipe','pipe','pipe']});
 let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);
 const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>{try{assert.equal(code,0);assert(!err.includes(sentinel));resolve(out.trim().split('\n').map(JSON.parse));}catch(e){reject(e);}})});
 child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{query_plan_id:'qplan_synthetic',sql:'SELECT fixture',question:'查看合成结果',requested_outputs:['analysis']},_meta:{botmuxTrustedCaller:actor}}})+'\n');
 const reply=(await done)[0];replies.push(JSON.stringify(reply));return reply;
}
try{
 for(mode of ['good','computed','wrong','no_execution','foreign_execution','percent_bad','percent_good','table','table_note','model_table_note','file_only','retry_file','retry_print','helper_table','sparse_table','model_draft','qualitative','empty','cli_crash']){
  calls=0;const before=queryCalls;const result=await run();
  const visible=JSON.stringify(result.result.content);assert(!visible.includes(sentinel));assert(!visible.includes('5.30'));assert(!visible.includes(root));
  const delivery=result.result._meta?.botmuxHostDelivery;assert(delivery);
  if(mode==='cli_crash')assert(delivery.markdown.includes('错误编号'));
  else if(['wrong','no_execution','foreign_execution','percent_bad','model_draft'].includes(mode)){
   assert(delivery.markdown.includes('部分数字未能核验，已省略'));assert(delivery.markdown.includes('结论保留'));assert(!delivery.markdown.includes('错误编号'));
   assert(!delivery.markdown.includes(mode==='wrong'?'0.53':mode==='model_draft'?'87654.32':['no_execution','foreign_execution'].includes(mode)?'5.30':'0.3962'));
  }else if(mode==='percent_good')assert(delivery.markdown.includes('39.62%'));
  else if(mode==='table'){assert(delivery.markdown.includes('中文表头'));assert(delivery.markdown.includes('5.30'));assert(!delivery.markdown.includes('87654.32'));}
  else if(mode==='table_note')assert(delivery.markdown.includes(syntheticTable+'\n\n'+syntheticNote),'reply file separates table notes before delivery');
  else if(mode==='model_table_note'){
   assert(delivery.markdown.includes(syntheticTable+'\n\n说明保留。'),'model note is checked as prose rather than discarded as a table row');
   assert(!delivery.markdown.includes('87654.32'));
  }
  else if(mode==='helper_table'){assert(delivery.markdown.includes('39.62%'));assert(delivery.markdown.includes('5.30'));assert(!delivery.markdown.includes('部分数字'));}
  else if(mode==='sparse_table'){assert(delivery.markdown.includes('此表数字未能核验，已省略'));assert(!delivery.markdown.includes('| 分组 |'));assert(delivery.markdown.includes('结论保留'));}
  else if(mode==='qualitative')assert(delivery.markdown.includes('可能与结算节奏有关'));
  else if(mode==='empty'){assert(delivery.markdown.includes('分析未能完成'));assert(delivery.markdown.includes('2.10'));}
  else { assert(delivery.markdown.includes('5.30'),mode);if(mode==='computed')for(const token of ['2.65','0.55','52.38%'])assert(delivery.markdown.includes(token),token); }
  if(['wrong','model_draft'].includes(mode)){
   const trace=readFileSync(join(home,'active-results-v1','audit.jsonl'),'utf8').trim().split('\n').map(JSON.parse).map(e=>e.numeric_verification).filter(Boolean).at(-1);
   const draftPath=join(home,'active-results-v1','numeric-task-debug',trace.numericDiagnosticId,'draft.md');
   const original=readFileSync(draftPath,'utf8');
   assert.equal(original,mode==='wrong'?'合计 0.53。结论保留。':'SYNTHETIC_DRAFT_ONLY 87654.32。结论保留。\n');
   assert.equal(lstatSync(draftPath).mode&0o777,0o600);
   assert(!delivery.markdown.includes(mode==='wrong'?'0.53':'87654.32'),'private draft never supplies numeric evidence');
  }
  assert(!delivery.markdown.includes('未能采集'));assert(!delivery.markdown.includes('failed_command'));
  assert.equal(queryCalls-before,1);assert.equal(calls,1,'no syntax/content rewrite or additional model round');
 }
 mode='good';const before=queryCalls;const continued=await run('continue_query_result_for_user');
 assert(continued.result._meta.botmuxHostDelivery.markdown.includes('5.30'));assert.equal(queryCalls,before,'follow-up uses its locked source');
 const auditPath=join(home,'active-results-v1','audit.jsonl');assert(existsSync(auditPath));
 const raw=readFileSync(auditPath,'utf8');assert(!raw.includes(sentinel));assert(!raw.includes('print(total)'));assert(!raw.includes('5.30'));assert(!raw.includes('result.json'));assert(!raw.includes('SYNTHETIC_DRAFT_ONLY'));assert(!replies.some(text=>text.includes('SYNTHETIC_DRAFT_ONLY')));
 const traces=raw.trim().split('\n').map(JSON.parse).map(e=>e.numeric_verification).filter(Boolean);
 assert(traces.some(e=>e.numericExecutionCommands>0));assert(traces.some(e=>e.numericExecutionFiles>0));assert(traces.some(e=>e.numericOmittedCount>0));
 const failedFileTraces=traces.filter(e=>e.numericFileEvidenceSkipReasons?.includes('failed_command'));
 assert(failedFileTraces.some(e=>e.numericExecutionFiles>0 && e.numericOmittedCount===0),'successful retry file results survive failed commands');
 assert(failedFileTraces.some(e=>e.numericOmittedCount===0),'successful printed results survive earlier failed commands');
 assert(traces.some(e=>e.numericOmittedTypes?.percentage>0));assert(traces.some(e=>e.numericOmittedTypes?.other>0));
 assert(traces.filter(e=>e.numericOmittedTypes).every(e=>Object.keys(e.numericOmittedTypes).sort().join(',')==='amount,count,other,percentage'
  && Object.values(e.numericOmittedTypes).every(n=>Number.isSafeInteger(n)&&n>=0)
  && Object.values(e.numericOmittedTypes).reduce((a,b)=>a+b,0)===(e.numericOmittedCount??0)));
 const diagnosticRoot=join(home,'active-results-v1','numeric-task-debug');assert(existsSync(diagnosticRoot));
 const ids=traces.map(e=>e.numericDiagnosticId).filter(Boolean);assert(ids.length>0);
 for(const id of ids){
  assert.match(id,/^[a-f0-9]{32}$/);assert(!replies.some(text=>text.includes(id)),'diagnostic id stays in audit, not result receipts or delivery');
  const path=join(diagnosticRoot,id);assert(existsSync(path));assert.equal(lstatSync(path).mode&0o777,0o700);
  assert(existsSync(join(path,'commands.json')));assert(existsSync(join(path,'tmp')));
  assert(!existsSync(join(path,'reply.md')));assert(!existsSync(join(path,'input.json')));assert(!existsSync(join(path,'outputs')));
 }
 const failedArchive=traces.find(e=>e.numericStatus==='failed'&&e.numericDiagnosticId);assert(failedArchive);assert.equal(JSON.parse(readFileSync(join(diagnosticRoot,failedArchive.numericDiagnosticId,'meta.json'),'utf8')).partial,true,'failed/interrupted tasks never claim complete logs');
 assert(readdirSync(diagnosticRoot).filter(x=>/^[a-f0-9]{32}$/.test(x)).length<=20);
 assert(traces.filter(e=>e.numericSourceAudit).every(e=>e.numericSourceAudit.kinds.every(kind=>['source','execution'].includes(kind))));
 for(const id of readdirSync(diagnosticRoot).filter(x=>/^[a-f0-9]{32}$/.test(x))){
  const path=join(diagnosticRoot,id,'meta.json'),meta=JSON.parse(readFileSync(path,'utf8'));meta.createdAt=Date.now()-25*60*60*1000;writeFileSync(path,JSON.stringify(meta),{mode:0o600});
 }
 const queriesBeforeRestart=queryCalls;await run('unknown_synthetic_tool',false,home);
 assert.equal(queryCalls,queriesBeforeRestart);assert.equal(readdirSync(diagnosticRoot).filter(x=>/^[a-f0-9]{32}$/.test(x)).length,0,'fresh MCP startup with gate off expires old diagnostics without a query');
 const offHome=join(root,'off-plugin');mode='table_note';const offReply=await run('deliver_query_result_for_user',false,offHome);
 assert.equal(offReply.result._meta.botmuxHostDelivery.markdown,syntheticTable+'\n\n'+syntheticNote,'ungated delivery applies only the blank-line fix');
 assert(!existsSync(join(offHome,'active-results-v1','numeric-task-debug')),'actual ungated worker never retains diagnostics');
 const scheduledHome=join(root,'scheduled-plugin'),scheduled={...caller,senderType:'bot',source:'schedule_creator',taskId:'abc01234',turnId:'schedule:abc01234:11111111-1111-4111-8111-111111111111'};
 mode='good';const firstScheduled=await run('deliver_query_result_for_user',true,scheduledHome,scheduled);
 assert.equal(JSON.parse(firstScheduled.result.content[0].text).status,'submitted');assert(firstScheduled.result._meta.botmuxHostDelivery.markdown.includes('5.30'));
 assert.equal(queryIdentities.at(-1).request_user_union_id,caller.requestUserUnionId);
 assert.equal(queryIdentities.at(-1).request_lark_app_id,caller.requestLarkAppId);
 assert.equal(queryIdentities.at(-1).caller_source,'schedule_creator');assert.equal(queryIdentities.at(-1).caller_task_id,scheduled.taskId);
 const qBeforeFollow=queryCalls,mBeforeFollow=calls;
 const ownFollow=await run('continue_query_result_for_user',true,scheduledHome,{...caller,turnId:'om_schedule_followup'});
 assert(ownFollow.result._meta.botmuxHostDelivery.markdown.includes('5.30'));assert.equal(queryCalls,qBeforeFollow);assert.equal(calls,mBeforeFollow+1);
 const other={...caller,requestUserOpenId:'ou_other',requestUserUnionId:'on_other',turnId:'om_other_followup'};
 for(const [actor,session] of [[other,'numeric-session'],[{...caller,turnId:'om_other_session'},'other-session']]){
  const beforeCalls=calls,beforeQueries=queryCalls,denied=await run('continue_query_result_for_user',true,scheduledHome,actor,session);
  assert(!JSON.stringify(denied).includes('5.30'));assert.equal(calls,beforeCalls);assert.equal(queryCalls,beforeQueries);
 }
 await run('deliver_query_result_for_user',true,scheduledHome,{...other,turnId:'om_other_requery'});
 assert.equal(queryIdentities.at(-1).request_user_union_id,other.requestUserUnionId);
 for(const change of [{taskId:'other'},{source:undefined},{turnId:'schedule:abc01234:'}]){
  const beforeQueries=queryCalls,denied=await run('deliver_query_result_for_user',true,scheduledHome,{...scheduled,...change});
  assert(!denied.result._meta?.botmuxHostDelivery);assert.equal(queryCalls,beforeQueries);
 }
 queryFailure=true;const modelsBeforeFailure=calls;
 const failedSchedule=await run('deliver_query_result_for_user',true,scheduledHome,{...scheduled,turnId:'schedule:abc01234:22222222-2222-4222-8222-222222222222'});
 assert.equal(JSON.parse(failedSchedule.result.content[0].text).status,'submitted');
 assert.equal(failedSchedule.result._meta.botmuxHostDelivery.readPolicy,'receipt-only');
 assert(!JSON.stringify(failedSchedule.result.content).includes('SYNTHETIC_PRIVATE_QUERY_FAILURE'));assert.equal(calls,modelsBeforeFailure);
 console.log('numeric MCP: actual Python stdout/file provenance, partial body/table/percent checks, one draft/query, protected receipt and persistent audit isolation passed');
}finally{server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});}
