import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {ResultStore} from '../src/mcp/result-store.js';
import {ResourceOperationScope} from '../src/mcp/resource-operation-scope.js';
import {executePrivateLarkTool} from '../src/mcp/private-lark-executor.js';
import {createNativeHostTools} from '../src/result-agent/native-host-tools.js';
import {followupProcessingFailure} from '../src/mcp/followup-processing-failure.js';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const home=mkdtempSync(join(tmpdir(),'processing-safety-')),oldNow=Date.now;let now=1900000000000,ordinal=0,call=0;Date.now=()=>now;
const frame=(method='POST',path='/open-apis/base/v3/bases')=>({callId:(++call).toString(16).padStart(48,'0'),command:'api',method,url:'https://open.feishu.cn'+path,body:Buffer.from('{}').toString('base64')});
const ack=(request,value={code:0,data:{base_token:'base_component'}})=>({callId:request.callId,status:200,body:Buffer.from(JSON.stringify(value)).toString('base64')});
function setup(){const identity={unionId:'on_component',appId:'cli_component',sessionId:'component-'+(++ordinal)},caller={...identity,openId:'ou_component',turnId:'om_component'};
 const store=new ResultStore({pluginHome:join(home,'store-'+ordinal),secret:'component-only-key-'.repeat(2)}),record=store.put(identity,{}),revision={version:record.version,generationId:record.generationId};
 store.claimExternalEffects(identity,revision,'legacy-unknown');const before=readFileSync(store.effectPath(identity));
 const options={store,identity,revision,caller,resourceIdentity:'bot',channelId:'a'.repeat(64),approve:async()=>true,assertAuthority(){},assertLive:async()=>{}};
 return{store,identity,revision,options,scope:new ResourceOperationScope(options),legacyUnchanged:()=>assert.deepEqual(readFileSync(store.effectPath(identity)),before)};
}
const help=command=>{
 if(!command.length)return 'Usage:\n  lark-cli [command]\nAvailable Commands:\n  api  API\n  base  Base\nFlags:\n  -h, --help   help\n';
 if(command.join('/')==='base')return 'Usage:\n  lark-cli base [command]\nAvailable Commands:\n  +table-delete  Delete\n  +table-DELETE  Delete\n  +base-create  Create\nFlags:\n  -h, --help   help\n';
 if(command.join('/')==='base/+base-create')return 'Usage:\n  lark-cli base +base-create [flags]\nFlags:\n  -h, --help   help\n      --fields string   fields\nRisk: write\n';
 if(command[0]==='api')return 'Usage:\n  lark-cli api METHOD PATH [flags]\nFlags:\n  -h, --help   help\nRisk: write\n';
 return 'Usage:\n  lark-cli base +table-delete [flags]\nFlags:\n  -h, --help   help\nRisk: high-risk-write\n';
};
try{
 const c=setup(),root=frame();await c.scope.begin(root);c.scope.acknowledge(ack(root));const before=readFileSync(c.scope.path);
 for(const r of [frame('DELETE','/open-apis/base/v3/bases/base_component/tables/tbl_component'),frame('DELETE','/open-apis/base/v3/bases/base_component/tables/tbl_component/fields/fld_component'),frame('POST','/open-apis/base/v3/bases/base_component/tables/tbl_component/records/batch_delete')]){
  await assert.rejects(c.scope.begin(r),/destructive_operation_denied/);assert.deepEqual(readFileSync(c.scope.path),before);
 }c.legacyUnchanged();
 let credentials=0,dispatches=0;const scratch=join(home,'scratch');mkdirSync(scratch,{mode:0o700});
 for(const args of [['base','+base-create','--fields','[]'],['base','+table-delete'],['base','+table-DELETE'],['api','delete','/open-apis/base/v3/bases/base_component/tables/tbl_component'],['api','POST','/open-apis/base/v3/bases/base_component/tables/tbl_component/records/BATCH_DELETE'],['api','POST','/open-apis/base/v3/bases/base_component/tables/tbl_component/records/batch_delete//'],['api','DELETE','/open-apis/base/v3/bases/base_component/tables/tbl_component'],['api','POST','/open-apis/base/v3/bases/base_component/tables/tbl_component/records/batch%5fdelete']]){
  await assert.rejects(executePrivateLarkTool({request:{args,deadlineMs:now+10000},binding:{realBinary:'/bin/echo',appId:'cli_component',resourceIdentity:'bot'},scratchRoot:scratch,assertAuthority(){},readHelp:help,credential:async()=>{credentials++;throw Error('must_not_get_token');},run:async()=>{dispatches++;throw Error('must_not_dispatch');}}),/destructive_operation_denied/);
 }assert.equal(credentials,0);assert.equal(dispatches,0);
 for(const [change,category]of [[{status:403,value:{code:991001,msg:'PRIVATE_RESPONSE_SENTINEL'}},'http_status'],[{status:200,value:{code:991002,msg:'PRIVATE_RESPONSE_SENTINEL'}},'provider_error'],[{status:undefined,value:{code:0}},'http_status'],[{failed:true,value:{code:0}},'transport'],[{status:204,body:''},'response_json']]){
  const s=setup(),r=frame();await s.scope.begin(r);s.scope.acknowledge(ack(r));const next=frame('POST','/open-apis/base/v3/bases/base_component/tables');await s.scope.begin(next);
  const response={...ack(next,change.value),...Object.fromEntries(Object.entries(change).filter(([k])=>k!=='value'))};assert.throws(()=>s.scope.acknowledge(response),/outcome_unknown/);
  const persisted=s.scope.read();assert.equal(persisted.state,'unknown');assert(persisted.pending);assert.equal(persisted.receipts.length,1);assert.equal(persisted.lastAckFailure.category,category);assert.equal(persisted.lastAckFailure.observedAt,now);
  assert(!readFileSync(s.scope.path,'utf8').includes('PRIVATE_RESPONSE_SENTINEL'));assert.equal(readdirSync(s.scope.root).filter(n=>n.endsWith('.ack')).length,1);
  const unknownBytes=readFileSync(s.scope.path),reserved=s.scope.budget.snapshot().reserved;assert.throws(()=>s.scope.acknowledge(ack(next)),/outcome_unknown/);assert.deepEqual(readFileSync(s.scope.path),unknownBytes);assert.equal(s.scope.budget.snapshot().reserved,reserved);await assert.rejects(new ResourceOperationScope(s.options).begin(frame()),/outcome_unknown/);s.legacyUnchanged();
 }
 for(const data of [{},{base_token:'base_one',app_token:'base_other'}]){const x=setup(),r=frame();await x.scope.begin(r);assert.throws(()=>x.scope.acknowledge(ack(r,{code:0,data})),/resource_ack_required/);assert.equal(x.scope.read().lastAckFailure.category,'resource_identity');assert(x.scope.read().pending);x.legacyUnchanged();}
 let stopped;const tools=createNativeHostTools({binding:()=>({threadId:'thread',turnId:'turn'}),check(){},deadlineMs:now+10000,execute:async()=>({exitCode:4,effectsPossible:true,stdout:'',stderr:'private-response'}),onUncertain:()=>{stopped=true;}});
 assert.equal((await tools.handle({threadId:'thread',turnId:'turn',tool:'lark_cli',callId:'call',arguments:{args:['fixture']}})).success,false);assert(stopped);
 await assert.rejects(tools.finish(),error=>{const safe=followupProcessingFailure(error.message);assert.equal(safe.error_code,'result_agent_external_tool_outcome_unknown');assert.equal(safe.stage,'result_processing');assert.equal(safe.delivery_attempted,false);assert(!JSON.stringify(safe).includes('private-response'));return true;});
 const s=setup(),deliveryId='data-followup-00000000-0000-0000-0000-000000000001';
 const receipt=()=>s.store.audit(s.identity,'om_delivery','',s.revision.version,'delivery_receipt',now,{generationId:s.revision.generationId,deliveryReceipt:{deliveryId,status:'delivered',messageId:'om_component',attachmentMessageIds:[]},analysisOutcome:{status:'completed'}});
 receipt();now++;s.store.audit(s.identity,'om_failure','',s.revision.version,'result_processing_failed',now,{generationId:s.revision.generationId,processingFailure:followupProcessingFailure('result_agent_external_tool_outcome_unknown')});
 const status=s.store.deliveryStatus(s.identity);assert.equal(status.status,'delivered');assert.equal(status.deliveryId,deliveryId);assert.equal(status.analysis.status,'completed');assert.equal(status.latestAttempt.error_code,'result_agent_external_tool_outcome_unknown');assert.equal(status.latestAttempt.delivery_attempted,false);
 now++;receipt();assert.equal(s.store.deliveryStatus(s.identity).latestAttempt.error_code,'result_agent_external_tool_outcome_unknown','late old receipt must retain newer failure');
 now++;s.store.audit(s.identity,'om_new_delivery','',s.revision.version,'result_processing_started',now,{generationId:s.revision.generationId});now++;s.store.audit(s.identity,'om_new_delivery','',s.revision.version,'delivery_receipt',now,{generationId:s.revision.generationId,deliveryReceipt:{deliveryId:'data-followup-00000000-0000-0000-0000-000000000002',status:'delivered',messageId:'om_new',attachmentMessageIds:[]},analysisOutcome:{status:'completed'}});assert.equal(s.store.deliveryStatus(s.identity).latestAttempt,undefined);
 now++;receipt();assert.equal(s.store.deliveryStatus(s.identity).deliveryId,'data-followup-00000000-0000-0000-0000-000000000002','old receipt update must not replace newer logical delivery');
 const tail=setup();tail.store.audit(tail.identity,'om_old','',tail.revision.version,'delivery_requested',now,{generationId:tail.revision.generationId});now++;tail.store.audit(tail.identity,'om_new','',tail.revision.version,'result_processing_started',now,{generationId:tail.revision.generationId});const tailReceipt=(turn,id)=>tail.store.audit(tail.identity,turn,'',tail.revision.version,'delivery_receipt',++now,{generationId:tail.revision.generationId,deliveryReceipt:{deliveryId:id,status:'delivered',messageId:'om_tail',attachmentMessageIds:[]}});tailReceipt('om_new','data-followup-00000000-0000-0000-0000-000000000002');tailReceipt('om_old',deliveryId);assert.equal(tail.store.deliveryStatus(tail.identity).deliveryId,'data-followup-00000000-0000-0000-0000-000000000002');
 const noReceipt=setup();noReceipt.store.audit(noReceipt.identity,'om_failure','',noReceipt.revision.version,'result_processing_failed',now,{generationId:noReceipt.revision.generationId,processingFailure:followupProcessingFailure('result_agent_external_tool_outcome_unknown')});assert.equal(noReceipt.store.deliveryStatus(noReceipt.identity).latestAttempt.error_code,'result_agent_external_tool_outcome_unknown');
 s.store.put(s.identity,{});assert.equal(s.store.deliveryStatus(s.identity).latestAttempt,undefined);s.legacyUnchanged();
 const wrong=setup();wrong.store.audit(wrong.identity,'om_failure','',wrong.revision.version,'result_processing_failed',now,{generationId:'00000000-0000-0000-0000-000000000099',processingFailure:followupProcessingFailure('result_agent_external_tool_outcome_unknown')});assert.equal(wrong.store.deliveryStatus(wrong.identity).latestAttempt,undefined);
 console.log(JSON.stringify({suite:'processing-safety',deleteDeniedBeforeCredentialAndDispatch:true,scopedDeleteAndBatchDeleteDenied:true,failedAckCategories:5,unknownAndLegacyPreserved:true,processingFailureNotDeliveryFailure:true,lastReceiptAndLatestAttemptSeparated:true,revisionAndGenerationBound:true,networkCalls:0,businessCalls:0}));
}finally{Date.now=oldNow;rmSync(home,{recursive:true,force:true});}
