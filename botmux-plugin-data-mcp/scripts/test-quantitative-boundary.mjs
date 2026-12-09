import { quantitativeTestPython } from './quantitative-test-python.mjs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { quantitativePolicyEnabled, verifyQuantitativeCandidate, assertQuantitativeSeal, appendQuantitativeStorageNotice } from '../src/result-agent/quantitative-verification.js';
import { userFailureMarkdown } from '../src/mcp/user-failure-delivery.js';
import { ResultStore } from '../src/mcp/result-store.js';
if(process.env.BOTMUX_FENCED_RUN!=='1')throw new Error('fenced_runtime_required');
const root=mkdtempSync(join(tmpdir(),'numeric-boundary-'));
const envelope={manifest:{columns:[{name:'a'}]},rows:[{a:'0.10'},{a:'0.20'}]};
const base={schema_version:1,markdown:'结果如下。 {{fact:t}}',facts:{t:{expression:{op:'sum',column:'a',input:{op:'source'}}}}};
const args={envelope,source:Buffer.from(JSON.stringify(envelope)),files:[],outbound:root,taskId:randomUUID(),python:quantitativeTestPython(),deadlineMs:Date.now()+30000};
try {
 // Independently chosen JSON precision boundaries. Preserve FACT operands
 // without changing existing SCALAR/format ingress or the delivery seal.
 const constantEnvelope={manifest:{columns:[{name:'score',type:'Decimal(18,2)'}]},rows:[{score:'1.00'}]};
 for(const fenced of [false,true])for(const [token,expected]of [
  ['7.0000000000000001',null],['9007199254740993','9,007,199,254,740,993.00'],['7.0','7.00']]){
  const raw='{"schema_version":1,"markdown":"独立结论。数值 {{fact:x}}。","facts":{"x":{"expression":{"op":"multiply","left":{"op":"sum","input":{"op":"source"},"column":"score"},"right":'+token+'},"format":{"places":2.0}}}}';
  const result=await verifyQuantitativeCandidate({...args,envelope:constantEnvelope,
   source:Buffer.from(JSON.stringify(constantEnvelope)),candidate:fenced?'```json\n'+raw+'\n```':raw,partial:true});
  assert.equal(result.audit.numericOmittedCount,expected===null?1:0,'JSON rounding must not bypass integer validation');
  assert.equal(result.audit.numericStatus,expected===null?'partial':'verified');
  if(expected!==null)assert(result.markdown.includes(expected),'integer constants must reach Decimal without JS rounding');
  assertQuantitativeSeal(result);
 }
 // Independent text labels and integer scores; no observed query/response data.
 const marker='SYNTH_PROVENANCE_CANARY';
 const provenanceEnvelope={manifest:{columns:[{name:'category',type:'String'},{name:'score',type:'Int64'}]},
  rows:[1,2].map(n=>({category:marker+n,score:n*3-1}))};
 const explanation='我是怎么算的：按输入维度筛选，再比较排序后的值。';
 const candidateFor=n=>({schema_version:1,markdown:explanation+'\n\n结果：{{fact:top}}。另一个数：999.99。',
  facts:{top:{expression:{op:'value',column:'score',row:0,input:{op:'sort',by:[{column:'score',descending:true}],
   input:{op:'filter',input:{op:'source'},condition:{op:'eq',column:'category',value:marker+n}}}}}}});
 const provenance=await verifyQuantitativeCandidate({...args,envelope:provenanceEnvelope,
  source:Buffer.from(JSON.stringify(provenanceEnvelope)),candidate:JSON.stringify(candidateFor(2)),partial:true});
 assert(provenance.markdown.startsWith(explanation),'model-authored computation explanation must remain');
 assert(!provenance.markdown.includes(marker),'program provenance must not appear in the user body');
 assert(!provenance.markdown.includes('计算范围：'));assert(!provenance.markdown.includes('筛选：'));
 assert(!provenance.markdown.includes('另一个数'),'unverified numeric clauses must not leave fragments');
 assert(provenance.markdown.includes('结果：5。'),'independent verified result must remain');
 assert(!provenance.markdown.includes('（未核验）'));assert.equal(provenance.audit.numericOmittedCount,1);
 const notice='数字轻检查只核对数值来源或程序计算，不证明用法正确';
 assert(provenance.markdown.endsWith('部分数字未能核验，已省略'));assert.equal(provenance.markdown.split(notice).length,2);
 const summary=provenance.audit.numericSourceAudit;
 assert.deepEqual(summary.kinds,['fact']);assert(summary.count>0);assert.match(summary.hash,/^[a-f0-9]{64}$/);
 const changed=await verifyQuantitativeCandidate({...args,envelope:provenanceEnvelope,
  source:Buffer.from(JSON.stringify(provenanceEnvelope)),candidate:JSON.stringify(candidateFor(1)),partial:true});
 assert.notEqual(changed.audit.numericSourceAudit.hash,summary.hash,'changed filter scope must change its audit digest');
 const store=new ResultStore({pluginHome:join(root,'audit'),secret:'S'.repeat(32)});
 store.audit({unionId:'on_synthetic',appId:'cli_synthetic',sessionId:'synthetic'},'synthetic-turn','synthetic',1,
  'result_agent_succeeded',Date.now(),provenance.audit);
 const auditText=readFileSync(store.auditPath,'utf8');
 assert.deepEqual(JSON.parse(auditText).numeric_verification.numericSourceAudit,summary);
 assert(!auditText.includes(marker));assert(!JSON.stringify(provenance.audit).includes(marker));
 assertQuantitativeSeal(provenance);
 const config={value:name=>name==='DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID'?'cli_test':undefined};
 assert.equal(quantitativePolicyEnabled({protectedResult:true,appId:'cli_test',runtimeConfig:config}),true);
 for(const args of [{protectedResult:false,appId:'cli_test'},{protectedResult:true,appId:'cli_other'},{protectedResult:true,appId:undefined}])
  assert.equal(quantitativePolicyEnabled({...args,runtimeConfig:config}),false);
 assert.equal(quantitativePolicyEnabled({protectedResult:true,appId:'cli_test',runtimeConfig:{value:()=>undefined}}),false);
 const good=await verifyQuantitativeCandidate({...args,candidate:JSON.stringify(base)});
 assert(good.markdown.includes('0.30'));assertQuantitativeSeal(good);
 // Exercise all compatibility forms through JSON, the real Python child,
 // partial rendering and the immutable host seal (independent small decimals).
 const sourceRelation={op:'source'};
 const compatibility={schema_version:1,markdown:'**Summary**: {{fact:total}}, {{fact:ratio}}, {{fact:distinct}}。missing {{fact:absent}}.\n\nNext paragraph. {{table:scaled}}',
  facts:{total:{expression:{op:'aggregate',input:sourceRelation,group_by:[],columns:{total:{op:'sum',column:'a'}}}},
   ratio:{expression:{op:'percent',left:{op:'field',column:'a'},right:{op:'field',column:'a'}},input:{op:'filter',input:sourceRelation,condition:{op:'eq',column:'a',value:'0.20'}}},
   distinct:{expression:{op:'count_distinct',input:sourceRelation},column:'a'}},
  tables:{scaled:{expression:{op:'select',input:sourceRelation,columns:{value:{op:'add',left:0.1,right:0.2}}}}}};
 const compatible=await verifyQuantitativeCandidate({...args,candidate:JSON.stringify(compatibility),partial:true});
 assert(compatible.markdown.includes('**Summary**: 0.30, 100.00%, 2。\n\nNext paragraph.'));
 assert(compatible.markdown.includes('| 0.3 |'));assert(!compatible.markdown.includes('0.30000000000000004'));
 assert.equal(compatible.quantitativeSeal.status,'partial');assertQuantitativeSeal(compatible);
 assert(compatible.audit.numericDrafts.some(d=>d.reasons.some(r=>r.code==='missing_reference')));
 appendQuantitativeStorageNotice(good);assertQuantitativeSeal(good);
 assert.throws(()=>assertQuantitativeSeal({...good,markdown:good.markdown+'999'}),/numeric_seal_changed/);
 const wrong={...base,markdown:'只有 999.99。'+base.markdown};
 const marked=await verifyQuantitativeCandidate({...args,candidate:JSON.stringify(wrong)});assert(!marked.markdown.includes('只有'));assert(!marked.markdown.includes('（未核验）'));assertQuantitativeSeal(marked);
 const partial=await verifyQuantitativeCandidate({...args,candidate:JSON.stringify(wrong),partial:true});
 assert(partial.markdown.includes('0.30'));assert(!partial.markdown.includes('999'));assert.equal(partial.quantitativeSeal.status,'partial');
 const fallback=await verifyQuantitativeCandidate({...args,candidate:'{}',partial:true,draftStage:'repair'});
 assert.equal(fallback.quantitativeSeal.status,'partial');assert(fallback.markdown.includes('分析部分未能通过核验'));
 assert(fallback.markdown.includes('0.10'));assert(fallback.markdown.includes('0.20'));assertQuantitativeSeal(fallback);
 assert.deepEqual(fallback.audit.numericDrafts,[{stage:'repair',format:'json',status:'partial',reasonCount:1,reasons:[{kind:'candidate',code:'invalid_candidate'}]}]);
 const fenced=await verifyQuantitativeCandidate({...args,candidate:'```json\n'+JSON.stringify(base)+'\n```'});
 assert(fenced.markdown.includes('0.30'));assert.equal(fenced.audit.numericDrafts[0].format,'fenced_json');
 const prose=await verifyQuantitativeCandidate({...args,candidate:'请核实口径。999.99。',partial:true});
 assert(prose.markdown.includes('请核实口径'));assert(!prose.markdown.includes('999'));assert.equal(prose.audit.numericDrafts[0].format,'markdown');
 const bareReference=await verifyQuantitativeCandidate({...args,candidate:'{fact:missing}',partial:true});
 assert.equal(bareReference.audit.numericDrafts[0].format,'markdown');assert(!bareReference.markdown.includes('{fact:'));assertQuantitativeSeal(bareReference);
 const malformed=await verifyQuantitativeCandidate({...args,candidate:'{"markdown":',partial:true});
 assert.equal(malformed.audit.numericDrafts[0].format,'invalid_json');assertQuantitativeSeal(malformed);
 const controller=new AbortController();controller.abort();
 await assert.rejects(verifyQuantitativeCandidate({...args,candidate:JSON.stringify(base),signal:controller.signal}),/timeout/);
 await assert.rejects(verifyQuantitativeCandidate({...args,candidate:JSON.stringify(base),deadlineMs:Date.now()-1}),/timeout/);
 const unreferenced=await verifyQuantitativeCandidate({...args,envelope:{manifest:{columns:[{name:'a',type:'Int64'}]},rows:[{a:1},{a:2}]},candidate:JSON.stringify({...base,charts:{unused:{expression:{op:'source'},x:'a',series:[{column:'a',kind:'line'}]}}})});
 assert(!unreferenced.markdown.includes('本次查询返回范围'));assert(unreferenced.audit.numericSourceAudit.count>0);
 assert(!unreferenced.audit.numericSourceAudit.kinds.includes('chart'));assert(!unreferenced.markdown.includes('verified-unused.png'));assert.equal(unreferenced.files.length,0);assertQuantitativeSeal(unreferenced);
 const incompleteEnvelope={...envelope,manifest:{...envelope.manifest,truncated:true}};
 const incomplete=await verifyQuantitativeCandidate({...args,envelope:incompleteEnvelope,candidate:JSON.stringify({...base,markdown:'观察如下。{{table:t}}{{chart:c}}',tables:{t:{expression:{op:'source'}}},charts:{c:{expression:{op:'source'},x:'a',series:[{column:'a',kind:'line'}]}}})});
 assert.equal(incomplete.quantitativeSeal.status,'partial');assert(incomplete.markdown.includes('结果不完整'));assert(!incomplete.markdown.includes('已核验数据图'));
 assert(incomplete.markdown.includes('观察如下。\n\n| '));assert(/\n\n!\[结果不完整的数据图\]/.test(incomplete.markdown));assertQuantitativeSeal(incomplete);
 const qualitative=await verifyQuantitativeCandidate({...args,candidate:JSON.stringify({schema_version:1,markdown:'这是需要进一步解释的现象。1月范围尚待确认。请核实口径。'}),partial:true});
 assert.equal(qualitative.quantitativeSeal.status,'not_applicable');assert(qualitative.markdown.includes('这是需要进一步解释的现象'));assert(qualitative.markdown.includes('1月'));assertQuantitativeSeal(qualitative);
 const fake=join(root,'slow-python');
 writeFileSync(fake,`#!/bin/sh\nexec '${args.python.replaceAll("'","'\\''")}' -c 'import time;time.sleep(30)'\n`,{mode:0o700});
 const runningAbort=new AbortController();
 const delayed=verifyQuantitativeCandidate({...args,python:fake,candidate:JSON.stringify(base),signal:runningAbort.signal});
 setTimeout(()=>runningAbort.abort(),60);
 await assert.rejects(delayed,/numeric_verifier_failed|timeout/);
 const file=join(root,'file.txt');writeFileSync(file,'source bytes');
 const output=await verifyQuantitativeCandidate({...args,files:[{path:file,filename:'custom.txt',type:'document'}],candidate:JSON.stringify(base)});
 assert(output.markdown.includes('自由附件尚未接入程序核验'));assertQuantitativeSeal(output);assert.equal(output.files.length,0);assert.equal(output.discardedFiles.length,1);
 const disguised=await verifyQuantitativeCandidate({...args,files:[{path:file,filename:'fake.png',type:'chart'}],candidate:JSON.stringify(base)});assert.equal(disguised.files.length,0);
 // Pause the real verifier subprocess while its immutable request is queued.
 // Replacing the source pathname must not re-bless different bytes as an image.
 const race=mkdtempSync(join(root,'race-')), image=join(race,'custom.png'), mark=join(race,'started'), release=join(race,'release');
 execFileSync(args.python,['-c','from PIL import Image;import sys;Image.new("RGB",(2,2),"white").save(sys.argv[1])',image]);
 const wrapper=join(race,'delayed-python');
 writeFileSync(wrapper,`#!/usr/bin/env python3\nimport pathlib,time,os,sys\npathlib.Path(${JSON.stringify(mark)}).write_text('started')\nwhile not pathlib.Path(${JSON.stringify(release)}).exists():time.sleep(.01)\nos.execvp(${JSON.stringify(args.python)},[${JSON.stringify(args.python)}]+sys.argv[1:])\n`,{mode:0o700});
 const withChart={...base,markdown:base.markdown+' {{chart:c}} ![custom](custom.png)',charts:{c:{expression:{op:'source'},x:'a',series:[{column:'a',kind:'line'}]}}};
 const pending=verifyQuantitativeCandidate({...args,candidate:JSON.stringify(withChart),outbound:race,python:wrapper,files:[{path:image,filename:'custom.png',type:'chart'}]});
 for(let i=0;i<150&&!existsSync(mark);i++)await new Promise(r=>setTimeout(r,20));
 assert(existsSync(mark));writeFileSync(image,'not an image: amount=999999');writeFileSync(release,'go');
 await assert.rejects(pending,/numeric_artifact_changed/);
 assert(!readdirSync(race).some(name=>name.startsWith('result-agent-')),'late seal failure must clean generated chart');
 // Program-chart presence plus explicit reference decides attachment reuse.
 const custom=join(root,'special.png');
 execFileSync(args.python,['-c','from PIL import Image;import sys;Image.new("RGB",(2,2),"white").save(sys.argv[1])',custom]);
 const imageFile={path:custom,filename:'special.png',type:'chart'};
 const chartCandidate={...base,markdown:base.markdown+' {{chart:c}}',charts:{c:{expression:{op:'source'},x:'a',series:[{column:'a',kind:'line'}]}}};
 for (const reference of ['', '![特殊图](special.png)', '[Image omitted] [特殊图](special.png)', '![数值999.99](special.png)', '[数值999.99](special.png)']) {
   const result=await verifyQuantitativeCandidate({...args,deadlineMs:Date.now()+30000,candidate:JSON.stringify({...chartCandidate,markdown:chartCandidate.markdown+' '+reference+' 未知999.99。'}),files:[imageFile]});
   assert.equal(result.files.length,reference?2:1);
   assert.equal(result.audit.numericOmittedImages,reference?0:1);
   assert.equal(result.markdown.includes('图表未经程序核验'),!!reference);
   assert.equal(result.markdown.includes('special.png'),!!reference);
   if(reference)assert.equal(result.markdown.match(/\(special.png\)/g).length,1,'explicit image is not appended again');
   assert(!result.markdown.includes('999.99'));
   assert(!result.markdown.includes(String.fromCharCode(0xfdd0)),'omission markers cannot survive in artifact labels');
   assertQuantitativeSeal(result);
 }
 const specialOnly=await verifyQuantitativeCandidate({...args,deadlineMs:Date.now()+30000,candidate:JSON.stringify(base),files:[imageFile]});
 assert.equal(specialOnly.files.length,1);assert(specialOnly.markdown.includes('图表未经程序核验'));assertQuantitativeSeal(specialOnly);
 const failure=userFailureMarkdown({error_code:'result_agent_numeric_validation_failed'});
 assert(failure.includes('numeric_verification'));assert(!failure.includes('已完成核验'));
 console.log('numeric boundary: app/protection opt-in, independent Decimal, bounded partial/failure, deadline/cancel, trusted notice and file/body mutation passed');
} finally {rmSync(root,{recursive:true,force:true});}
