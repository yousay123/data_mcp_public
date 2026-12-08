import { canonicalContext } from './test-result-context-fixture.mjs';
// Independent formulas: historical days, symbolic channels, integer cents and
// count multiples. No fixture originated from a query, conversation or export.
const columns=[{name:'day',type:'Date'},{name:'channel',type:'String'},{name:'amount',type:'Decimal(20,2)'},{name:'count',type:'UInt64'}];
const rows=(days,channels)=>Array.from({length:days*channels},(_,i)=>{
 const d=Math.floor(i/channels),c=i%channels;
 return {day:`2002-02-${String(d%7+1).padStart(2,'0')}`,channel:`SYNTH_${String.fromCharCode(65+c)}`,
  amount:(((d+1)*(c+1)*125)/100).toFixed(2),count:(d+1)*(c+1)*3};
});
const result=(data,truncated=false)=>({status:'success',datasource:'tchouse-c',query_id:'synthetic_acceptance',columns,rows:data,row_count:data.length,
 truncated,truncation_uncertain:false,...(truncated?{rows_before_limit_at_least:data.length+1}:{}),result_context:canonicalContext(columns)});
export const numericRealCases=[
 {id:'daily',question:'按日汇总金额和笔数，说明主要变化。金额的源单位未提供，不猜币种。',result:result(rows(7,1)),outputs:['analysis'],expected:{amountTotal:'35.00',countTotal:84}},
 {id:'channels',question:'按渠道拆分每日金额和笔数，分析各渠道合计与占比。金额的源单位未提供，不猜币种。',result:result(rows(7,3)),outputs:['analysis'],expected:{channelAmounts:['35.00','70.00','105.00'],channelCounts:[84,168,252]}},
 {id:'trend',question:'展示每日金额的走势图，并解释主要变化。金额的源单位未提供，不猜币种。',result:result(rows(7,1)),outputs:['analysis','chart'],expected:{chartRequired:true,amountTotal:'35.00'}},
 {id:'facts_and_reasons',question:'金额和笔数有什么变化？给出数据依据，并将可能原因明确标为推测，不把相关性写成因果。',result:result(rows(7,1)),outputs:['analysis'],expected:{amountTotal:'35.00',countTotal:84}},
 {id:'qualitative',question:'只解释金额汇总与笔数统计的区别，不作数值比较，也不猜业务成功口径。',result:result(rows(7,1)),outputs:['analysis'],expected:{qualitative:true}},
 {id:'truncated',question:'这份返回数据已截断。请基于已返回行展示结果并解释限制，不能把返回范围当作全量。',result:result(rows(96,1),true),outputs:['analysis'],expected:{incomplete:true}},
];
export function acceptanceRecord(id,result,error,elapsedMs) {
 const audit=result?.audit||error?.resultAgentAudit||{};
 const first=audit.numericDrafts?.find(d=>d.stage==='initial'&&d.format!=='unavailable');
 const completed=!!result;
 const failureCodes=new Set(['result_agent_claude_inference_failed','result_agent_model_request_failed','result_agent_model_request_timeout',
  'result_agent_timeout','result_agent_numeric_validation_failed','result_agent_context_budget_exceeded','result_agent_cli_turn_failed',
  'result_agent_cli_snapshot_failed','result_agent_parent_disconnected','result_agent_token_budget_unavailable','result_agent_numeric_verifier_failed']);
 return {case:id,completed,elapsedMs,firstDraftSeen:!!first,
  firstDraftComplete:first?first.status==='verified':null,
  firstDraftAccepted:first?['verified','partial','not_applicable'].includes(first.status)&&!first.reasons?.length:null,
  modelRepairCount:Number.isSafeInteger(audit.modelRepairCount)?audit.modelRepairCount:0,
  syntaxRepairCount:Number.isSafeInteger(audit.numericSyntaxRepairs)?audit.numericSyntaxRepairs:0,
  contentRepairCount:Math.max(0,(audit.modelRepairCount||0)-(audit.numericSyntaxRepairs||0)),
  programRecovery:!!audit.numericModelFailure,
  tableFallback:result?.markdown?.includes('分析部分未能通过核验')===true,
  failureCardExpected:!completed, failureCode:completed?null:failureCodes.has(error?.message)?error.message:'other',
  modelRequests:Number.isSafeInteger(audit.modelAttemptCount)?audit.modelAttemptCount:0,
  numericStatus:['verified','partial','not_applicable','failed'].includes(audit.numericStatus)?audit.numericStatus:'unknown'};
}
