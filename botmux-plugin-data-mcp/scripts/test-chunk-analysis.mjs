import assert from 'node:assert/strict';
import {analyzeChunks,sourceUnits,chunkConfig} from '../src/result-agent/chunk-analysis.js';
import {decodeModelRows} from '../src/result-agent/model-input.js';
const response=args=>({message:{tool_calls:[{id:'synthetic-map',function:{name:'record_chunk_facts',arguments:JSON.stringify(args)}}]},trace:{modelAttemptCount:1}});
const data=p=>JSON.parse(p.messages.find(m=>m.role==='user').content);
const facts=(d,evidence)=>({chunk_id:d.chunk_id,summary:'New synthetic evidence.',facts:evidence?[{statement:'Source scalar.',evidence}]:[],uncertainties:[]});
async function run(rows,options={}){
 const envelope={rows},original=structuredClone(envelope),requests=[];let measures=0;
 const result=await analyzeChunks({envelope,question:'Inspect this new synthetic fixture only.',model:'synthetic',config:{concurrency:1,targetTokens:1500,...options.config},
  narrative:()=>{},combine:(a,b)=>({...a,...b,modelAttemptCount:(a.modelAttemptCount||0)+(b.modelAttemptCount||0)}),
  measure:async p=>{measures++;return options.measure?options.measure(p):{inputTokens:500+500*decodeModelRows(data(p)).length,contextLimitTokens:20000};},
  call:async p=>{requests.push(p);return options.call?options.call(p,requests.length):response(facts(data(p)));},...options.overrides});
 assert.deepEqual(envelope,original);return {result,requests,measures};
}
const empty=await run([]);assert.equal(empty.measures,0);assert.equal(empty.requests.length,0);assert.equal(empty.result.audit.chunkCount,0);assert.equal(empty.result.sourceCatalog.row_count,0);
const rows=[{id:'SYNTH',exact:'9007199254740993.1200',json:'{"x":1}',entries:[null,'0001',{amount:'1.2300e+2'},[false,42]],map:{'币种':{rate:'-0'}}}];
const expected=sourceUnits({rows}),seen=[];
const nested=await run(rows,{call:async p=>{
 const d=data(p),units=decodeModelRows(d),contexts=[...units,...(d.context_rows?decodeModelRows(d.context_rows):[])];
 const schema=p.tools[0].function.parameters.properties.facts.items.properties.evidence.items;
 assert.equal(p.tools[0].function.strict,true);assert.deepEqual(new Set(schema.properties.source_ref.enum),new Set(contexts.map(u=>u.source_ref)));
 const evidence=[];
 for(const unit of units){seen.push(unit.source_ref);assert.deepEqual(unit.value,JSON.parse(JSON.stringify(expected.byRef.get(unit.source_ref).value)));
  if(unit.source_ref==='r0')evidence.push({source_ref:'r0',path:['fields','exact']});
  else evidence.push({source_ref:unit.source_ref,path:unit.value===null||typeof unit.value!=='object'?[]:Array.isArray(unit.value)?[1]:[Object.keys(unit.value)[0]]});
 }
 // Base-row context remains legitimate when only nested units fit in a chunk.
 if(!units.some(u=>u.source_ref==='r0')){assert(contexts.some(u=>u.source_ref==='r0'));evidence.push({source_ref:'r0',path:['fields','id']});}
 return response(facts(d,evidence));
}});
assert.deepEqual(seen,expected.units.map(u=>u.source_ref));assert.equal(nested.result.audit.chunkCoveredUnits,expected.units.length);
const resolved=nested.result.summaries.flatMap(x=>x.facts.flatMap(f=>f.evidence.map(e=>e.value)));
for(const value of ['9007199254740993.1200',null,'0001','1.2300e+2',42,'-0'])assert(resolved.includes(value));
for(const [label,evidence] of [
 ['foreign',[{source_ref:'FOREIGN',path:[]}]],['object',[{source_ref:'r0',path:[]}]],
 ['missing',[{source_ref:'r0',path:['fields','absent']}]],['json-string',[{source_ref:'r0',path:['fields','json','x']}]],['empty',[]],
]){
 let calls=0;await assert.rejects(run(rows.slice(0,1).map(r=>({exact:r.exact,json:r.json})),{call:async p=>{calls++;return response(facts(data(p),evidence));}}),/result_agent_chunk_failed/,label);assert.equal(calls,2,label);
}
let calls=0;
const repaired=await run([{amount:'0009007199254740993'}],{call:async p=>{
 calls++;const d=data(p);if(calls===1)return response(facts(d,[{source_ref:'FOREIGN',path:[]} ]));
 const feedback=JSON.parse(p.messages.at(-1).content);assert.equal(feedback.reason,'unknown_source_ref');assert.deepEqual(feedback.issues,[{fact_index:0,citation_index:0,reason:'unknown_source_ref'}]);
 assert(!JSON.stringify(feedback).includes('0009007199254740993'));
 return response(facts(d,[{source_ref:'r0',path:['fields','amount']}]));
}});assert.equal(repaired.result.audit.chunkRetries,1);assert.equal(repaired.result.summaries[0].facts[0].evidence[0].value,'0009007199254740993');
calls=0;await assert.rejects(run([{amount:1}],{call:async p=>{
 calls++;if(calls===2){const feedback=JSON.parse(p.messages.at(-1).content);assert.equal(feedback.issues.length,64);assert.equal(feedback.issues_truncated,true);}
 const d=data(p),args=facts(d);args.facts=Array.from({length:70},()=>({statement:'Synthetic invalid reference.',evidence:[{source_ref:'FOREIGN',path:[]}]}));return response(args);
}}),/result_agent_chunk_failed/);assert.equal(calls,2);
// Actual window capacity and output reserve dominate soft chunk targets.
let generated=0;
await run([{amount:'1'}],{config:{targetTokens:undefined},measure:async()=>({inputTokens:80000-10000-1024,contextLimitTokens:80000}),call:async p=>{generated++;return response(facts(data(p)));}});assert.equal(generated,1);
await assert.rejects(run([{amount:'1'}],{config:{targetTokens:undefined},measure:async()=>({inputTokens:80000-10000-1024+1,contextLimitTokens:80000}),call:async()=>{generated++;}}),/chunk_unit_too_large/);assert.equal(generated,1);
// A failed later block never returns partial summaries to the final executor.
calls=0;await assert.rejects(run([{n:0},{n:1},{n:2}],{config:{targetTokens:1000},call:async p=>{
 calls++;const d=data(p);return response(facts(d,[{source_ref:calls===1?'r0':'FOREIGN',path:['fields','n']}]));
}}),e=>{assert.equal(e.message,'result_agent_chunk_failed');assert.equal(e.modelTrace.chunkSucceeded,1);assert.equal(e.modelTrace.chunkCoveredUnits,1);return true;});assert.equal(calls,3);
const now=Date.now;let clock=now();try{
 Date.now=()=>clock;calls=0;await assert.rejects(run([{n:1},{n:2}],{config:{targetTokens:1000},overrides:{deadlineMs:clock+1000},call:async p=>{calls++;clock+=1001;return response(facts(data(p)));}}),/result_agent_timeout/);assert.equal(calls,1);
}finally{Date.now=now;}
await assert.rejects(run([{huge:'X'.repeat(4*1024*1024)}]),/chunk_unit_too_large/);
assert.throws(()=>chunkConfig({value:key=>key==='DATA_MCP_RESULT_CHUNKING'?'unexpected':undefined}),/invalid_chunk_config/);
console.log('chunk coverage, exact citations, bounded correction, capacity and deadline passed');
