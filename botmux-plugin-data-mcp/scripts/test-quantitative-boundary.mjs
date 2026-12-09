import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { quantitativePolicyEnabled, verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
const root=mkdtempSync(join(tmpdir(),'numeric-boundary-'));
const envelope={manifest:{columns:['value']},rows:[{value:'1.25'},{value:'2.75'}]};
const source=Buffer.from(JSON.stringify(envelope));
const opts={envelope,source,files:[],outbound:root,taskId:randomUUID(),deadlineMs:Date.now()+30000};
try {
 for(const protectedResult of [true,false]) for(const appId of ['cli_synthetic','cli_other'])
  assert.equal(quantitativePolicyEnabled({protectedResult,appId,runtimeConfig:{value:()=> 'cli_synthetic'}}),protectedResult&&appId==='cli_synthetic');
 const value=await verifyQuantitativeCandidate({...opts,candidate:'合计 4.00。错误 87654.32。结论保留。',executionSources:{outputs:['4.00'],commandCount:1}});
 assert(value.markdown.includes('4.00'));assert(!value.markdown.includes('87654.32'));assert(value.markdown.includes('结论保留'));
 assert.equal(value.audit.numericOmittedCount,1);assertQuantitativeSeal(value);
 assert.deepEqual(value.audit.numericSourceAudit.kinds,['source','execution']);
 const attachment=join(root,'synthetic.txt');writeFileSync(attachment,'INDEPENDENT_SYNTHETIC_ATTACHMENT');
 const file={path:attachment,filename:'synthetic.txt',type:'document'};
 const normal=await verifyQuantitativeCandidate({...opts,candidate:'合计 4.00。',files:[file],executionSources:{outputs:['4.00']}});
 assert.equal(normal.files.length,1,'ordinary attachments remain available');assertQuantitativeSeal(normal);
 writeFileSync(attachment,'CHANGED');assert.throws(()=>assertQuantitativeSeal(normal),/seal_changed/);
 await assert.rejects(verifyQuantitativeCandidate({...opts,candidate:'结论。',deadlineMs:Date.now()-1}),/timeout/);
 const aborted=new AbortController();aborted.abort();await assert.rejects(verifyQuantitativeCandidate({...opts,candidate:'结论。',signal:aborted.signal}),/timeout/);
 const safe=safeQuantitativeAudit({...value.audit,outputs:['PRIVATE_OUTPUT'],command:'PRIVATE_COMMAND',rows:[{secret:'PRIVATE_ROW'}],numericSourceAudit:{...value.audit.numericSourceAudit,text:'PRIVATE_TEXT'}});
 assert(!JSON.stringify(safe).includes('PRIVATE'));
 assert.equal(safe.numericExecutionCommands,1);assert.equal(safe.numericOmittedCount,1);
 const projected=safeQuantitativeAudit({...value.audit,numericFileEvidenceSkipReasons:['failed_command','PRIVATE_SKIP_PATH','failed_command',123,{path:'PRIVATE_ROW'}]});
 assert.deepEqual(projected.numericFileEvidenceSkipReasons,['failed_command']);assert(!JSON.stringify(projected).includes('PRIVATE'));
 const skipped=await verifyQuantitativeCandidate({...opts,candidate:'错误 87654.32。结论保留。',executionSources:{outputs:[],incomplete:true,fileSkipReasons:['failed_command','PRIVATE_SKIP_PATH']}});
 assert.equal(skipped.audit.numericOmittedCount,1);assert.deepEqual(skipped.audit.numericFileEvidenceSkipReasons,['failed_command']);
 assert(!skipped.markdown.includes('failed_command'));assert(!skipped.markdown.includes('未能采集'));assert(skipped.markdown.includes('部分数字未能核验'));

 const typed=await verifyQuantitativeCandidate({...opts,candidate:'金额 87654.32元。占比 65.43%。笔数 7654笔。其他 43.21。结论保留。'});
 assert.deepEqual(typed.audit.numericOmittedTypes,{amount:1,percentage:1,count:1,other:1});
 const typedSafe=safeQuantitativeAudit({...typed.audit,numericOmittedTypes:{amount:2,percentage:-1,count:NaN,other:'PRIVATE_RAW',PRIVATE_KEY:5}});
 assert.deepEqual(typedSafe.numericOmittedTypes,{amount:2,percentage:0,count:0,other:0});assert(!JSON.stringify(typedSafe).includes('PRIVATE'));
 for(const bad of [undefined,null,[],{amount:50001,percentage:Infinity,count:1.5,other:{raw:'PRIVATE'}}]){
  const projected=safeQuantitativeAudit({...typed.audit,numericOmittedTypes:bad});
  assert.deepEqual(projected.numericOmittedTypes,{amount:0,percentage:0,count:0,other:0});
 }
 console.log('numeric boundary: existing app opt-in, actual output values, partial omissions, generic artifacts, seal, deadline/cancel and audit projection passed');
}finally{rmSync(root,{recursive:true,force:true});}
