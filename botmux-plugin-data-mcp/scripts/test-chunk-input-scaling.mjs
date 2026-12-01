import assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {analyzeChunks,sourceUnits} from '../src/result-agent/chunk-analysis.js';
import {decodeModelRows} from '../src/result-agent/model-input.js';
const plain=v=>JSON.parse(JSON.stringify(v));
export const syntheticRows=()=>Array.from({length:4218},(_,i)=>Object.fromEntries(Array.from({length:38},(_,j)=>['synthetic_field_'+j,
 j===0?'SYNTH_'+i%14:j===1?String(i):j===2?'9007199254740993123456789':j===3?null:j<14?createHash('sha256').update(`synthetic/${i}/${j}`).digest('hex').slice(0,22):'SYNTH_CONDITION_'+j+'_'+i%7])));
export const syntheticJsonRows=()=>Array.from({length:4218},(_,i)=>Object.fromEntries(Array.from({length:38},(_,j)=>['synthetic_field_'+j,
 j===0?'SYNTH_'+i%14:j===1?String(i):j===2?'9007199254740993123456789':j===3?null:j===4?JSON.stringify({o:'SYNTH_'+i%14,i,exact:'0009007199254740993123456789',u:'合成Unicode',n:null,rules:[['SYNTH','UNKNOWN',String(i%7)]]}):'SYNTH_CONSTANT_'+j])));
export async function runScaling(analyze=analyzeChunks,checkNewWire=true,rows=syntheticRows(),config={},contextLimitTokens=262144){
 const envelope={rows},original=structuredClone(envelope),source=sourceUnits(envelope);
 let wireAssertion;
 const wireHash=createHash('sha256');
 const counts={measure:0,map:0,bytes:0,maxBytes:0,sourceRefs:[]};
 const result=await analyze({envelope,question:'Summarize synthetic evidence and limits. Preserve all objects and exact values.',config:{concurrency:1,...config},model:'synthetic-only',
  measure:async payload=>{wireHash.update('measure'+JSON.stringify(payload));counts.measure++;return {inputTokens:Math.ceil(Buffer.byteLength(JSON.stringify(payload))/3),contextLimitTokens};},
  call:async payload=>{try{
   wireHash.update('call'+JSON.stringify(payload));counts.map++;const data=JSON.parse(payload.messages.at(-1).content),units=decodeModelRows(data);
   const bytes=Buffer.byteLength(JSON.stringify(payload));counts.bytes+=bytes;counts.maxBytes=Math.max(bytes,counts.maxBytes);
   counts.sourceRefs.push(...units.map(u=>u.source_ref));
   if(checkNewWire){
    const contexts=[...units,...(data.context_rows?decodeModelRows(data.context_rows):[])],byRef=new Map(contexts.map(u=>[u.source_ref,u]));
    assert.deepEqual(data.row_context,[...new Set(units.map(unit=>`r${unit.source_row_index}`))]);
    const citation=payload.tools[0].function.parameters.properties.facts.items.properties.evidence.items;
    assert.equal(payload.tools[0].function.strict,true);assert.deepEqual(new Set(citation.properties.source_ref.enum),new Set(byRef.keys()));assert.deepEqual(citation.properties.path.enum,data.scalar_field_paths);
    for(const path of data.scalar_field_paths){assert.equal(path.length,2);assert.equal(path[0],'fields');assert([...byRef.values()].some(unit=>Object.hasOwn(unit.value?.fields??{},path[1])));}
    const example=data.scalar_citation_example;if(example){let value=byRef.get(example.source_ref)?.value;for(const key of example.path){assert(value&&Object.hasOwn(value,key),'advertised example must resolve to a source field');value=value[key];}assert(value===null||typeof value!=='object');}
    for(const ref of data.row_context)assert.deepEqual(byRef.get(ref),plain((({source_ref,source_row_index,value})=>({source_ref,source_row_index,value}))(source.byRef.get(ref))));
    const scope=Array.isArray(data.scope)?data.scope:decodeModelRows(data.scope);
    assert.equal(scope.reduce((n,r)=>n+r.source_units_in_chunk,0),units.length);
   }
   for(const unit of units)assert.deepEqual(unit.value,plain(source.byRef.get(unit.source_ref).value));
   return {message:{tool_calls:[{function:{name:'record_chunk_facts',arguments:JSON.stringify({chunk_id:data.chunk_id,summary:'Synthetic only',facts:[],uncertainties:[]})}}]},trace:{}};
  }catch(error){wireAssertion=error;throw error;}},narrative:()=>{},combine:(a,b)=>({...a,...b})}).catch(error=>{throw wireAssertion??error;});
 assert.deepEqual(counts.sourceRefs,source.units.map(u=>u.source_ref));assert.deepEqual(envelope,original);
 assert.equal(result.audit.chunkSucceeded,result.audit.chunkCount);
 const rawBytes=Buffer.byteLength(JSON.stringify(envelope));
 if(checkNewWire)assert(counts.bytes<rawBytes,'lossless chunk wire must avoid amplifying compressible scalar rows with duplicate raw contexts');
 return {wireHash:wireHash.digest('hex'),rawBytes,mapRequests:counts.map,planningPreflights:counts.measure,totalMapBytes:counts.bytes,maxMapBytes:counts.maxBytes,coverage:counts.sourceRefs.length};
}
export async function checkDefaultTarget(){
 const rows=syntheticJsonRows().slice(0,512);
 const normal=await runScaling(analyzeChunks,true,rows),explicit=await runScaling(analyzeChunks,true,rows,{targetTokens:32768}),largerWindow=await runScaling(analyzeChunks,true,rows,{},1048576);
 assert.equal(normal.wireHash,explicit.wireHash,'default and explicit benchmark target must send identical provider requests');assert.equal(normal.wireHash,largerWindow.wireHash,'larger service capacity must not enlarge default map requests');
 let calls=0;const result=await analyzeChunks({envelope:{rows:[{large:'SYNTH_'.repeat(16000)}]},question:'synthetic indivisible input',config:{concurrency:1},model:'synthetic',measure:async p=>({inputTokens:Math.ceil(JSON.stringify(p).length/2),contextLimitTokens:262144}),call:async p=>{calls++;const d=JSON.parse(p.messages.at(-1).content);assert.equal(decodeModelRows(d)[0].value.fields.large,'SYNTH_'.repeat(16000));return {message:{tool_calls:[{function:{name:'record_chunk_facts',arguments:JSON.stringify({chunk_id:d.chunk_id,summary:'',facts:[],uncertainties:[]})}}]},trace:{}};},narrative:()=>{},combine:(a,b)=>({...a,...b})});assert.equal(calls,1);assert.equal(result.audit.chunkSucceeded,1);
}
if(process.argv[1]&&realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))){await checkDefaultTarget();console.log('chunk input scaling passed: '+JSON.stringify({scalar:await runScaling(),jsonText:await runScaling(analyzeChunks,true,syntheticJsonRows())}));}
