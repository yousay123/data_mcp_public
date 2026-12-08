import assert from 'node:assert/strict';
import { numericRealCases, acceptanceRecord } from './numeric-real-cases.mjs';
assert.equal(numericRealCases.length,6);assert.equal(new Set(numericRealCases.map(c=>c.id)).size,6);
for(const item of numericRealCases){
 assert(item.result.rows.length);assert.equal(item.result.rows.length,item.result.row_count);
 assert(!item.outputs.includes('excel'));assert(item.result.rows.every(r=>r.channel.startsWith('SYNTH_')));
}
for(const item of numericRealCases.filter(c=>c.expected.amountTotal)) {
 const cents=item.result.rows.reduce((n,r)=>n+Math.round(Number(r.amount)*100),0);
 assert.equal(cents,3500);
}
const accepted=acceptanceRecord('daily',{audit:{numericDrafts:[{stage:'initial',status:'verified'}],numericStatus:'verified'}},null,1);
assert.equal(accepted.firstDraftComplete,true);assert.equal(accepted.firstDraftAccepted,true);assert.equal(accepted.failureCardExpected,false);
const partial=reason=>acceptanceRecord('daily',{audit:{numericDrafts:[{stage:'initial',format:'json',status:'partial',reasons:reason?[{kind:'narrative',code:'unbound_quantitative_text'}]:[]}],numericStatus:'partial'}},null,1);
assert.equal(partial(true).firstDraftAccepted,false,'filtered invalid content is not first-draft acceptance');
assert.equal(partial(false).firstDraftComplete,false,'incomplete source is not full passage');assert.equal(partial(false).firstDraftAccepted,true,'source incompleteness alone does not invalidate the draft');
const noDraft=acceptanceRecord('daily',null,{resultAgentAudit:{numericDrafts:[{stage:'initial',format:'unavailable',status:'failed'}]}},1);
assert.equal(noDraft.firstDraftSeen,false);assert.equal(noDraft.firstDraftAccepted,null);
const unavailable=acceptanceRecord('daily',null,{resultAgentAudit:{}},2);
assert.equal(unavailable.failureCode,'other');assert.equal(unavailable.firstDraftAccepted,null);assert.equal(unavailable.firstDraftSeen,false);assert.equal(unavailable.failureCardExpected,true);
const recovered=acceptanceRecord('daily',{markdown:'分析部分未能通过核验',audit:{numericModelFailure:'result_agent_model_request_failed',modelRepairCount:0,numericDrafts:[{stage:'initial',status:'repair'}],numericStatus:'partial'}},null,3);
assert.equal(recovered.firstDraftAccepted,false);assert(recovered.programRecovery);assert(recovered.tableFallback);assert.equal(recovered.modelRepairCount,0);
assert.equal(acceptanceRecord('daily',null,new Error('PRIVATE_ARBITRARY_ERROR_TEXT'),1).failureCode,'other');
const syntax=acceptanceRecord('daily',{audit:{modelRepairCount:1,numericSyntaxRepairs:1}},null,2);
assert.equal(syntax.modelRepairCount,1);assert.equal(syntax.syntaxRepairCount,1);assert.equal(syntax.contentRepairCount,0);
const mapped=acceptanceRecord('daily',{audit:{modelRepairCount:3,numericSyntaxRepairs:1,numericDrafts:[{stage:'initial',status:'repair'},{stage:'syntax',status:'verified'}]}},null,2);
assert.equal(mapped.contentRepairCount,0,'chunk/planning corrections are not numeric content rewrites');
assert.equal(acceptanceRecord('daily',{audit:{numericDrafts:[{stage:'repair',status:'verified'}]}},null,2).contentRepairCount,1);
console.log('real acceptance case definitions and report classification passed; NO real model was invoked by this unit test');
