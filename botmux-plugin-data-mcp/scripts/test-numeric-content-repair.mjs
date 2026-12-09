import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { numericContentRepairPayload, numericRepairFeedback } from '../src/result-agent/numeric-content-repair.js';
import { safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
import { quantitativeTestPython } from './quantitative-test-python.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const root=mkdtempSync(join(tmpdir(),'numeric-content-repair-'));
// Independent cent construction and text canary; no observed business records.
const envelope={manifest:{columns:[{name:'score',type:'Decimal(18,2)'}]},rows:[1,2,3].map(n=>({score:(n*125/100).toFixed(2)}))};
const relation={op:'source'};
const make=op=>JSON.stringify({schema_version:1,markdown:'独立结论保留。合计 {{fact:total}}。',
 facts:{total:{expression:{op,input:relation,column:'score'}}}});
const broken=make('unsupported_synthetic'), good=make('sum');
const args=()=>({candidate:broken,envelope,source:Buffer.from(JSON.stringify(envelope)),files:[],outbound:root,
 taskId:randomUUID(),python:quantitativeTestPython(),deadlineMs:Date.now()+30000,partial:true});
const chosen=process.argv[2];
const cases={
 async repaired(){
  let calls=0;
  const result=await verifyQuantitativeCandidate({...args(),repairContent:async info=>{
   calls++;assert.equal(info.candidate,broken);assert(info.deadlineMs<Date.now()+30000);
   assert.deepEqual(info.feedback,[{code:'unsupported_or_invalid_definition',factId:'total'},{code:'missing_reference',factId:'total'}]);
   return good;
  }});
  assert.equal(calls,1);assert(result.markdown.includes('7.50'),'supported revision must restore the computed total');
  assert.equal(result.audit.numericOmittedBeforeRepair,1);assert.equal(result.audit.numericOmittedAfterRepair,0);
  assert.equal(result.audit.numericContentRepairs,1);assert.equal(result.audit.numericStatus,'verified');assertQuantitativeSeal(result);
  const projected=safeQuantitativeAudit(result.audit);
  assert.equal(projected.numericContentRepairs,1);assert.equal(projected.numericOmittedBeforeRepair,1);assert.equal(projected.numericOmittedAfterRepair,0);
  assert(!JSON.stringify(projected).includes('total'));assert(!JSON.stringify(result).includes('feedback'));
 },
 async fallback(){
  const first=await verifyQuantitativeCandidate(args());
  for(const outcome of ['throw','invalid','hanging','unchanged']){
   let calls=0;
   const options=args();if(outcome==='hanging') options.deadlineMs=Date.now()+1800;
   const result=await verifyQuantitativeCandidate({...options,repairContent:async()=>{
    calls++;if(outcome==='throw')throw new Error('SYNTHETIC_PRIVATE_ERROR');
    if(outcome==='hanging')return new Promise(()=>{});
    return outcome==='invalid'?'{"markdown":':broken;
   }});
   assert.equal(calls,1);assert.equal(result.markdown,first.markdown,'failed repair must deliver the sealed initial reply');
   assert.equal(result.audit.numericContentRepairs,1);assert.equal(result.audit.numericOmittedAfterRepair,1);
   assert(!JSON.stringify(result.audit).includes('SYNTHETIC_PRIVATE_ERROR'));assertQuantitativeSeal(result);
  }
 },
 async once(){
  let calls=0;const budget={used:false};
  const options={...args(),contentRepairBudget:budget,repairContent:async()=>{calls++;return broken;}};
  const first=await verifyQuantitativeCandidate(options);
  const again=await verifyQuantitativeCandidate({...options,taskId:randomUUID()});
  assert.equal(calls,1,'one task must never get a second content revision');
  assert.equal(first.audit.numericContentRepairs,1);assert.equal(again.audit.numericContentRepairs,1);assertQuantitativeSeal(again);
 },
 async regression(){
  // One initial missing value. Independent source scores use the cent formula
  // above; the deliberately unmatched literal is unrelated to those scores.
  const draft=(version,after)=>JSON.stringify({schema_version:1,
   markdown:(version==='original'?'初稿结论保留。':'修订结论保留。')+'合计 {{fact:total}}。'
     +(after===2?'另值 999.99。':'')+'{{chart:'+version+'}}',
   facts:{total:{expression:{op:after===0?'sum':'unsupported_synthetic',input:relation,column:'score'}}},
   charts:{[version]:{expression:relation,x:'score',series:[{column:'score',kind:'line'}]}}});
  for(const after of [0,1,2]){
   const outbound=join(root,'comparison-'+after);mkdirSync(outbound);
   let calls=0;
   const result=await verifyQuantitativeCandidate({...args(),outbound,candidate:draft('original',1),repairContent:async()=>{calls++;return draft('revision',after);}});
   const selected=after>1?'original':'revision';
   assert.equal(calls,1);assert(result.markdown.startsWith(after>1?'初稿结论保留。':'修订结论保留。'),
    'a revision with more omissions must retain the initial body; ties and improvements select the revision');
   assert.equal(result.files.length,1);assert.equal(result.files[0].filename,'verified-'+selected+'.png');
   const generated=readdirSync(outbound).filter(name=>name.startsWith('result-agent-')).map(name=>join(outbound,name)).sort();
   assert.deepEqual(generated,result.files.map(file=>file.path).sort(),'only selected draft files may survive');
   assert.equal(result.audit.numericOmittedBeforeRepair,1);assert.equal(result.audit.numericOmittedAfterRepair,after,'audit must retain the actual revision omission count');
   assert.equal(result.audit.numericOmittedCount,Math.min(1,after),'delivered omission count belongs to the selected draft');
   assert.equal(result.audit.numericContentRepairs,1);assert.equal(result.audit.numericDrafts.length,2);
   assert.equal(safeQuantitativeAudit(result.audit).numericOmittedAfterRepair,after);assertQuantitativeSeal(result);
  }
 },
 async boundaries(){
  let calls=0;
  const verified=await verifyQuantitativeCandidate({...args(),candidate:good,repairContent:async()=>{calls++;return good;}});
  assert.equal(calls,0);assert.equal(verified.audit.numericContentRepairs,0);
  const controller=new AbortController();
  await assert.rejects(verifyQuantitativeCandidate({...args(),signal:controller.signal,repairContent:async()=>{controller.abort();return good;}}),/cli_stopped/);
  const originalNow=Date.now;let now=originalNow();Date.now=()=>now;
  try{await assert.rejects(verifyQuantitativeCandidate({...args(),deadlineMs:now+5000,repairContent:async()=>{now+=5001;return good;}}),/timeout/);}
  finally{Date.now=originalNow;}
  const image=join(root,'synthetic.png');
  execFileSync(quantitativeTestPython(),['-c','from PIL import Image;import sys;Image.new("RGB",(2,2),"white").save(sys.argv[1])',image]);
  await assert.rejects(verifyQuantitativeCandidate({...args(),files:[{path:image,filename:'synthetic.png',type:'chart'}],repairContent:async()=>{writeFileSync(image,'mutated');return good;}}),/artifact_changed|artifact_invalid/);
  assert(!readdirSync(root).some(name=>name.startsWith('result-agent-')));
  const feedback=numericRepairFeedback([{code:'unsupported_or_invalid_definition',kind:'fact',id:'total',data:'SYNTHETIC_PRIVATE'},
   {code:'missing_reference',id:'not a valid id',message:'SYNTHETIC_PRIVATE'}, {code:'unbound_quantitative_text',value:'SYNTHETIC_PRIVATE'},
   {code:'unsafe_narrative',id:'SYNTHETIC_PRIVATE'}]);
  assert.deepEqual(feedback,[{code:'unsupported_or_invalid_definition',factId:'total'},{code:'missing_reference'},{code:'unbound_quantitative_text'}]);
  const payload=numericContentRepairPayload('synthetic',{candidate:broken,envelope,question:'合成汇总',feedback});
  const info=JSON.parse(payload.messages.at(-1).content);
  assert.deepEqual(info.feedback,feedback);assert.deepEqual(info.envelope,envelope);assert.equal(payload.tools,undefined);
 }
};
try{for(const [name,run] of Object.entries(cases)){if(chosen&&chosen!==name)continue;await run();console.log('numeric content revision: '+name+' passed');}}
finally{rmSync(root,{recursive:true,force:true});}
