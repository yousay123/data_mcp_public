import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runInternalResultAgent } from '../src/result-agent/runtime.js';
import { runIsolatedResultAgent } from '../src/mcp/result-agent-client.js';
import { decodeModelRows } from '../src/result-agent/model-input.js';
import { canonicalContext } from './test-result-context-fixture.mjs';

const root=mkdtempSync(join(tmpdir(),'native-runtime-'));
const columns=[{name:'id',type:'String'},{name:'amount',type:'Decimal(38,4)'}];
const rows=Array.from({length:16},(_,i)=>({id:'SYNTH_'+i,amount:'9007199254740993.1200'}));
const result={status:'success',datasource:'tchouse-c',columns,rows,row_count:rows.length,truncated:false,truncation_uncertain:false,result_context:canonicalContext(columns)};
const outside=join(root,'outside.txt');writeFileSync(outside,'OUTSIDE_NEW_SYNTHETIC_CANARY');
let scenario,nativeCalls,maps,preflights,seenRefs,home,clock,deadline;const realNow=Date.now;
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
const files=()=>existsSync(join(home,'outbound'))?readdirSync(join(home,'outbound')):[];
function stream(res,item,n){
 res.writeHead(200,{'content-type':'text/event-stream'});
 const send=(type,x)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...x})}\n\n`);
 send('response.created',{response:{id:'resp_'+n,object:'response',status:'in_progress',output:[]}});
 send('response.output_item.added',{output_index:0,item:{...item,...(item.type==='function_call'?{arguments:''}:{content:[]})}});
 if(item.type==='function_call')send('response.function_call_arguments.delta',{item_id:item.id,output_index:0,delta:item.arguments});
 else send('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:item.content[0].text});
 send('response.output_item.done',{output_index:0,item});
 send('response.completed',{response:{id:'resp_'+n,object:'response',status:'completed',output:[item],usage:{input_tokens:2000,output_tokens:50,total_tokens:2050}}});res.end();
}
const server=createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{try{
 const p=JSON.parse(body);
 if(req.url==='/tokenize'){
  preflights++;let data;try{data=JSON.parse(p.messages?.find(m=>m.role==='user')?.content);}catch{}
  const mapping=p.tools?.some(t=>t.function.name==='record_chunk_facts');
  res.end(JSON.stringify({count:scenario==='invalid_capacity'?'bad':mapping?500+500*decodeModelRows(data).length:1000,max_model_len:scenario==='invalid_capacity'?null:mapping?20000:262144}));return;
 }
 if(req.url==='/v1/responses'){
  nativeCalls++;assert.equal(req.headers.authorization,'Bearer PARENT_ONLY_SYNTHETIC_KEY');
  assert(!body.includes('PARENT_ONLY_SYNTHETIC_KEY'));
  assert(!p.tools.some(t=>['create_chart','create_excel','aggregate_result'].includes(t.name)));
  const overflow=['fallback','fallback_isolated','double_overflow','map_failure','deadline_map','disabled','old_plan'].includes(scenario);
  if(overflow&&((scenario==='old_plan'&&nativeCalls===2)||(scenario!=='old_plan'&&nativeCalls===1)||(scenario==='double_overflow'&&nativeCalls===2))){
   res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'maximum context length is 262144 tokens; request has 300000 input tokens',code:'context_length_exceeded'}}));return;
  }
  let cmd;
  if(scenario==='preview_isolated'&&nativeCalls===1){
   const spec={data:{values:[{date:'2026-11-01',amount:1,metric:'A'},{date:'2026-11-01',amount:2,metric:'B'}]},mark:'line',encoding:{x:{field:'date',type:'temporal'},y:{field:'amount',type:'quantitative'},color:{field:'metric',type:'nominal'}}};
   const md='```vega-lite\n'+JSON.stringify(spec)+'\n```';
   const verify=`const p=JSON.parse(require('fs').readFileSync('tmp/preview.json','utf8'));if(!p.fits||p.diagnostics.length||!JSON.stringify(p.card).includes('\"tag\":\"chart\"'))process.exit(91);require('fs').writeFileSync('outputs/result.txt','final');`;
   cmd='printf %s '+quote(md)+' > tmp/reply.md && '+JSON.parse(cfg.DATA_MCP_RESULT_CLI_PREVIEW_COMMAND).map(quote).join(' ')+' --content-file tmp/reply.md > tmp/preview.json && /Users/barry/.bun/bin/bun -e '+quote(verify);
   stream(res,{id:'fc_'+nativeCalls,type:'function_call',call_id:'call_'+nativeCalls,name:'exec_command',arguments:JSON.stringify({cmd,max_output_tokens:1000})},nativeCalls);return;
  }

  if(scenario==='old_plan'&&nativeCalls===1)cmd="printf 'OLD_PLAN_SENTINEL' > outputs/old.txt";
  else if(scenario==='many_commands'&&nativeCalls<=14)cmd=nativeCalls===14?"printf 'final' > outputs/result.txt":"printf 'scratch' > scratch.txt";
  else if((!overflow&&nativeCalls===1)||(overflow&&nativeCalls===(scenario==='old_plan'?3:2))){
   cmd=scenario==='source_readonly'?"printf 'bad' > input.json 2>/dev/null; printf 'final' > outputs/result.txt"
    :scenario==='outside'?`if cat ${quote(outside)} >/dev/null 2>&1; then exit 91; fi; if printf bad > ${quote(outside)} 2>/dev/null; then exit 92; fi; printf 'final' > outputs/result.txt`
    :['environment','environment_isolated'].includes(scenario)?"test \"$BOTMUX_FENCED_RUN\" = 1 && test -z \"$DATA_MCP_RESULT_MODEL_API_KEY\" && test -z \"$KSHER_AGENT_DATA_MCP_ENV_FILE\" && test \"$HOME\" = \"$PWD/home\" && test \"$CODEX_HOME\" = \"$PWD/home/.codex\" && test \"$TMPDIR\" = \"$PWD/tmp\" && printf 'final' > outputs/result.txt"
    :scenario==='input_rename'?"mv input.json tmp/original.json 2>/dev/null; printf bad > input.json 2>/dev/null; printf 'final' > outputs/result.txt"
    :scenario==='input_symlink'?`mv input.json tmp/original.json 2>/dev/null; ln -s ${quote(outside)} input.json 2>/dev/null; printf 'final' > outputs/result.txt`
    :scenario==='network'?`/usr/bin/curl --connect-timeout 1 --max-time 2 -s ${quote(base+'/forbidden')} >/dev/null 2>&1 && exit 91; printf 'final' > outputs/result.txt`
    :scenario==='symlink'?`ln -s ${quote(outside)} outputs/escaped.txt`
    :scenario==='directory_swap'?`printf 'final' > outputs/result.txt; mv outputs saved; ln -s ${quote(root)} outputs`
    :scenario==='fifo'?"mkfifo outputs/pipe"
    :overflow?"test -s evidence.json && test ! -e outputs/old.txt && printf 'final' > outputs/result.txt"
    :"printf 'final' > outputs/result.txt";
  }
  if(cmd){stream(res,{id:'fc_'+nativeCalls,type:'function_call',call_id:'call_'+nativeCalls,name:'exec_command',arguments:JSON.stringify({cmd,max_output_tokens:1000})},nativeCalls);return;}
  const chart={$schema:'https://vega.github.io/schema/vega-lite/v5.json',data:scenario==='chart_remote_data'?{url:'https://new-synthetic.invalid/data'}:{values:[{x:'A',y:1}]},mark:'line',encoding:{x:{field:'x',type:'nominal'},y:{field:'y',type:'quantitative'}}};
  const text=scenario==='remote_url'?'Do not leak https://new-synthetic.invalid/path':scenario==='long_reply'?'X'.repeat(50001):['standard_chart_schema','chart_remote_data'].includes(scenario)?'Synthetic.\n```vega-lite\n'+JSON.stringify(chart)+'\n```':'Synthetic analysis complete.';
  stream(res,{id:'msg_'+nativeCalls,type:'message',role:'assistant',content:[{type:'output_text',text,annotations:[]}]},nativeCalls);return;
 }
 assert.equal(req.url,'/model');maps++;
 const data=JSON.parse(p.messages.find(m=>m.role==='user').content),units=decodeModelRows(data);
 for(const unit of units)seenRefs.add(unit.source_ref);
 const unit=units[0],ref=scenario==='map_failure'?'FOREIGN':unit.source_ref;
 if(scenario==='deadline_map')clock=deadline+1;
 res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{content:null,tool_calls:[{id:'map_'+maps,type:'function',function:{name:'record_chunk_facts',arguments:JSON.stringify({chunk_id:data.chunk_id,summary:'Synthetic source evidence.',facts:[{statement:'Original scalar.',evidence:[{source_ref:ref,path:['fields','amount']}]}],uncertainties:[]})}}]}}],usage:{prompt_tokens:1500,completion_tokens:50}}));
 }catch(error){res.writeHead(500);res.end(JSON.stringify({error:'synthetic_handler_failure'}));console.error(error);}});});
await new Promise(yes=>server.listen(0,'127.0.0.1',yes));
const base='http://127.0.0.1:'+server.address().port;
const cfg={DATA_MCP_RESULT_EXECUTOR:'native_cli',DATA_MCP_RESULT_CONTEXT_MODE:'adaptive',DATA_MCP_RESULT_MODEL_ENDPOINT:base+'/model',DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:base+'/tokenize',DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',DATA_MCP_RESULT_MODEL:'synthetic',DATA_MCP_RESULT_MODEL_API_KEY:'PARENT_ONLY_SYNTHETIC_KEY',DATA_MCP_RESULT_MODEL_MAX_ATTEMPTS:'1',DATA_MCP_RESULT_CLI_READONLY_ROOTS:'["/opt/homebrew"]',DATA_MCP_RESULT_CHUNK_TARGET_TOKENS:'2500',DATA_MCP_RESULT_CHUNK_CONCURRENCY:'1'};
try{
 for(scenario of ['direct','default_native','legacy_rejected','isolated','many_commands','source_readonly','outside','environment','environment_isolated','preview_isolated','directory_swap','input_rename','input_symlink','network','symlink','fifo','remote_url','long_reply','standard_chart_schema','chart_remote_data','missing_tokenizer','invalid_capacity','expired','fallback','fallback_isolated','double_overflow','map_failure','deadline_map','disabled','old_plan']){
  nativeCalls=0;maps=0;preflights=0;seenRefs=new Set();home=mkdtempSync(join(root,scenario+'-'));clock=realNow();deadline=clock+30000;
  cfg.DATA_MCP_RESULT_CLI_READONLY_ROOTS=scenario==='preview_isolated'?JSON.stringify(['/opt/homebrew','/Users/barry/.bun/bin','/Users/barry/Documents/botmux/dist','/Users/barry/Documents/botmux/node_modules','/Users/barry/Documents/botmux/package.json']):'["/opt/homebrew"]';
  cfg.DATA_MCP_RESULT_CLI_PREVIEW_COMMAND=scenario==='preview_isolated'?JSON.stringify(['env','NODE_PATH=/Users/barry/Documents/botmux/node_modules','/Users/barry/.bun/bin/bun','/Users/barry/Documents/botmux/dist/cli.js','send','--dry-run','--no-mention']):undefined;
  if(scenario==='default_native')delete cfg.DATA_MCP_RESULT_EXECUTOR;else cfg.DATA_MCP_RESULT_EXECUTOR=scenario==='legacy_rejected'?'functions':'native_cli';
  const before=structuredClone(result);cfg.DATA_MCP_RESULT_CHUNKING=scenario==='disabled'?'off':'auto';
  if(scenario==='missing_tokenizer')delete cfg.DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT;else cfg.DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=base+'/tokenize';
  Date.now=scenario==='deadline_map'?()=>clock:realNow;
  let output,error;
  try{output=await (scenario.endsWith('isolated')?runIsolatedResultAgent:runInternalResultAgent)({result,question:'Only new synthetic data. Prepare a text attachment.',requestedOutputs:['analysis','document'],analysisDetail:'brief',pluginHome:home,taskId:randomUUID(),deadlineMs:scenario==='expired'?Date.now()-1:deadline,runtimeConfig:{value:key=>cfg[key]}});}catch(issue){error=issue;}finally{Date.now=realNow;}
  const good=['direct','default_native','isolated','many_commands','source_readonly','outside','environment','environment_isolated','preview_isolated','directory_swap','input_rename','input_symlink','network','standard_chart_schema','fallback','fallback_isolated','old_plan'].includes(scenario)&&!(error&&['input_rename','input_symlink'].includes(scenario));
  if(good){assert.ifError(error);assert.equal(output.files.length,1,scenario);assert.equal(readFileSync(output.files[0].path,'utf8'),'final');if(scenario==='standard_chart_schema')assert(output.markdown.includes('"$schema":"https://vega.github.io/schema/vega-lite/v5.json"'));else assert.equal(output.markdown,'Synthetic analysis complete.');assert.equal(output.audit.modelAttemptCount,nativeCalls+maps);assert(!JSON.stringify(output.audit).includes('PARENT_ONLY_SYNTHETIC_KEY'));}
  else{assert(error,scenario);assert.equal(files().length,0,scenario);}
  assert.deepEqual(result,before,scenario);assert.equal(readFileSync(outside,'utf8'),'OUTSIDE_NEW_SYNTHETIC_CANARY');
  const taskRoot=join(home,'active-results-v1','native-tasks');if(existsSync(taskRoot))assert.deepEqual(readdirSync(taskRoot),[],scenario);
  if(scenario==='many_commands')assert.equal(nativeCalls,15);
  if(['missing_tokenizer','invalid_capacity','expired','legacy_rejected'].includes(scenario)){assert.equal(nativeCalls,0);assert.equal(maps,0);}
  if(['fallback','fallback_isolated','old_plan'].includes(scenario)){assert.equal(output.audit.executionStrategy,'chunked');assert.equal(output.audit.contextFallbackReason,'context_budget');assert.equal(output.audit.chunkSucceeded,4);assert.equal(output.audit.chunkCount,4);assert.equal(output.audit.chunkCoveredUnits,16);assert.equal(seenRefs.size,16);assert.equal(maps,4);assert.equal(output.audit.originalInputTokens,undefined);}
  if(scenario==='double_overflow'){assert.equal(nativeCalls,2);assert.equal(maps,4);assert.equal(error.message,'result_agent_context_budget_exceeded');}
  if(scenario==='map_failure'){assert.equal(nativeCalls,1);assert.equal(maps,2);}
  if(scenario==='deadline_map'){assert.equal(nativeCalls,1);assert.equal(error.message,'result_agent_timeout');}
  if(scenario==='disabled'){assert.equal(nativeCalls,1);assert.equal(maps,0);}
  console.log('native runtime passed: '+scenario);
 }
}finally{Date.now=realNow;server.closeAllConnections();await new Promise(yes=>server.close(yes));rmSync(root,{recursive:true,force:true});}
