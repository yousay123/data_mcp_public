import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ResultStore} from '../src/mcp/result-store.js';
import {ResourceOperationScope} from '../src/mcp/resource-operation-scope.js';
import {ResourceAuditBudget} from '../src/mcp/resource-audit-budget.js';
import {createHash} from 'node:crypto';
if(process.env.BOTMUX_FENCED_RUN!=='1')throw new Error('fenced_runtime_required');
const home=mkdtempSync(join(tmpdir(),'registered-authority-'));
const realNow=Date.now;let now=1_900_000_000_000;Date.now=()=>now;
const sha=b=>createHash('sha256').update(b).digest('hex');
let ordinal=0,call=0;
const base='/open-apis/base/v3/bases/app_component',table=base+'/tables/tbl_component';
const frame=(path=table+'/records/batch_create',body='{"opaque":"private-only"}',method='POST',command='api')=>({callId:(++call).toString(16).padStart(48,'0'),command,method,url:'https://open.feishu.cn'+path,body:Buffer.from(body).toString('base64')});
const ack=(f,data={})=>({callId:f.callId,status:200,body:Buffer.from(JSON.stringify({code:0,data})).toString('base64')});
async function setup({legacyUnknown=true}={}){
 const identity={unionId:'on_component',appId:'cli_component',sessionId:'component-'+(++ordinal)};
 const caller={...identity,openId:'ou_component',turnId:'om_initial'};
 const store=new ResultStore({pluginHome:join(home,'store-'+ordinal),secret:'component-only-key-'.repeat(2)});
 const active=store.put(identity,{state:'opaque'}),revision={version:active.version,generationId:active.generationId};
 store.claimExternalEffects(identity,revision,'legacy-unresolved');const legacy=readFileSync(store.effectPath(identity));
 let live=true;
 const options={store,identity,revision,caller,resourceIdentity:'bot',brand:'feishu',channelId:'a'.repeat(64),approve:async()=>true,assertAuthority(){if(!live)throw new Error('component_revoked')},assertLive:async()=>{if(!live)throw new Error('component_revoked')}};
 const original=new ResourceOperationScope(options),root=frame('/open-apis/base/v3/bases','{}');
 await original.begin(root);original.acknowledge(ack(root,{app_token:'app_component',url:'https://example.feishu.cn/base/app_component'}));
 const child=frame(base+'/tables','{}');await original.begin(child);original.acknowledge(ack(child,{id:'tbl_component'}));
 // Historical pre-guard journal, not a live DELETE or a fake model run.
 const old=original.read();if(legacyUnknown){old.state='unknown';old.pending={callId:'f'.repeat(48),channelId:'f'.repeat(64),root:false,intentHash:'f'.repeat(64),intent:{command:'base/+base-create',method:'DELETE',url:'https://open.feishu.cn'+base+'/tables/tbl_default',bodySha256:sha('')}};
 old.pending.reservation=original.budget.reserve({operationId:old.operationId,...old.pending});original.save(old);}const parent=readFileSync(original.path);
 const scope=(turn='om_resume',extra={})=>new ResourceOperationScope({...options,caller:{...caller,turnId:turn},...extra});
 return {...options,original,scope,revoke(){live=false},verify(){assert.deepEqual(readFileSync(original.path),parent);assert.deepEqual(readFileSync(store.effectPath(identity)),legacy)}};
}
try{
 const context=await setup();let approved=0;
 const scope=context.scope('om_resume',{approve:async intent=>{approved++;assert.equal(intent.resourceIdentity,'bot');assert.ok(!JSON.stringify(intent).includes('private-only'));assert.ok(!JSON.stringify(intent).includes('PRIVATE_QUERY_VALUE'));assert.equal(intent.url,'https://open.feishu.cn'+base);assert.equal(intent.command,'api');assert.equal(JSON.parse(intent.body).bodySha256,sha('{"opaque":"private-only"}'));assert.equal(intent.intentHash,sha(JSON.stringify([intent.command,intent.method,intent.url,sha(intent.body)])));return true}});
 const write=frame(table+'/records/batch_create?diagnostic=PRIVATE_QUERY_VALUE');assert.deepEqual(await scope.begin(write),{allowed:true,capture:true});assert.equal(approved,1);assert.equal(scope.read().resourceId,'app_component');scope.acknowledge(ack(write));context.verify();
 await assert.rejects(context.scope('om_alias').begin({...frame(table+'/records/batch_create?diagnostic=PRIVATE_QUERY_VALUE'),command:'base/+record-batch-create'}),/already_attempted/);
 for(const path of [base+'/tables',base+'/tables/tbl_foreign/records/batch_create','/open-apis/base/v3/bases/app_foreign/tables/tbl_component/records/batch_create'])await assert.rejects(context.scope('om_outside').begin(frame(path)),/outside_operation/);
 await assert.rejects(context.scope('om_delete').begin(frame(table,'','DELETE')),/destructive_operation_denied/);
 const transfer=frame('/open-apis/drive/v1/permissions/app_component/members/transfer_owner?type=bitable&remove_old_owner=false&old_owner_perm=edit&stay_put=false',JSON.stringify({member_type:'openid',member_id:'ou_component'}));
 const transferScope=context.scope('om_transfer');await transferScope.begin(transfer);transferScope.acknowledge(ack(transfer));assert.equal(transferScope.read().state,'transferred');
 await assert.rejects(context.scope('om_after_transfer').begin(frame(table+'/fields','{}')),/outcome_unknown/);context.verify();

 for(const kind of ['denied','cancelled','revoked','changed']){
  const c=await setup();let calls=0;
  const s=c.scope('om_cancel',{approve:async()=>{calls++;now+=1000;if(kind==='cancelled')throw new Error('component_cancelled');if(kind==='revoked')c.revoke();if(kind==='changed'){const v=c.original.read();v.diagnostic='changed';c.original.save(v)}return kind!=='denied'}});
  await assert.rejects(s.begin(frame()),kind==='denied'?/operation_denied/:kind==='cancelled'?/cancelled/:kind==='revoked'?/revoked/:/checkpoint_changed/);
  assert.equal(s.read().state,'denied');assert.equal(s.budget.snapshot().reserved,1); // Only old unknown retained.
  await assert.rejects(s.begin(frame()));assert.equal(calls,1);
  if(kind==='denied'||kind==='cancelled'){const next=c.scope('om_after_cancel');const f=frame();await next.begin(f);next.acknowledge(ack(f));c.verify()}
 }
 const unknown=await setup(),u=unknown.scope(),uf=frame();await u.begin(uf);
 await assert.rejects(unknown.scope('om_concurrent').begin(frame(table+'/fields','{}')),/outcome_unknown/);
 assert.throws(()=>u.acknowledge({...ack(uf),status:503}),/outcome_unknown/);
 await assert.rejects(unknown.scope('om_restart').begin(frame(table+'/fields','{}')),/outcome_unknown/);unknown.verify();

 const partial=await setup(),p=partial.scope(),pf=frame();await p.begin(pf);
 const atomic=partial.store.atomicWrite.bind(partial.store);let broken=true;
 partial.store.atomicWrite=(path,...args)=>{if(path===p.path&&broken){broken=false;throw new Error('component_commit_crash')}return atomic(path,...args)};
 assert.throws(()=>p.acknowledge(ack(pf)),/commit_crash/);partial.store.atomicWrite=atomic;
 await assert.rejects(partial.scope('om_during_repair').begin(frame(table+'/fields','{}')),/outcome_unknown/);
 assert.equal(partial.scope().recoverStoredAcknowledgement(),true);
 await assert.rejects(partial.scope('om_after_repair').begin(frame()),/already_attempted/);partial.verify();

 const stale=await setup();stale.store.put(stale.identity,{state:'changed'});await assert.rejects(stale.scope().begin(frame()),/version_changed/);
 const overlap=await setup();const old=overlap.original.read();old.pending.intent.url='https://open.feishu.cn'+table;overlap.original.save(old);await assert.rejects(overlap.scope().begin(frame()),/outcome_unknown/);
 const inFlight=await setup();const running=inFlight.original.read();running.state='active';inFlight.original.save(running);await assert.rejects(inFlight.scope().begin(frame()),/outcome_unknown/);
 const wrong=await setup();await assert.rejects(wrong.scope('om_wrong',{caller:{...wrong.caller,turnId:'om_wrong',openId:'ou_foreign'}}).begin(frame()),/binding_mismatch/);wrong.verify();
 const parallel=await setup({legacyUnknown:false});let enter,release;const entered=new Promise(r=>enter=r),gate=new Promise(r=>release=r);parallel.original.live=async()=>{enter();await gate};
 const oldWrite=parallel.original.begin(frame(table+'/fields','{"opaque":"old"}'));await entered;const adoption=parallel.scope('om_parallel'),adoptWrite=frame();await adoption.begin(adoptWrite);release();await assert.rejects(oldWrite,/outcome_unknown/);assert.equal(parallel.original.read().pending,null);adoption.acknowledge(ack(adoptWrite));
 await assert.rejects(parallel.original.begin({...frame(),command:'base/+record-batch-create'}),/already_attempted/);parallel.verify();
 const budget=new ResourceAuditBudget({root:wrong.original.root,store:wrong.store,maxBytes:512*1024*1024});
 const owner={operationId:'op_component',callId:'a',channelId:'b',namespace:'e'.repeat(64)},reservation=budget.reserve(owner);
 assert.throws(()=>budget.reserve({...owner,callId:'c'}),/outcome_unknown/);budget.release(reservation,owner);
 console.log('registered authority passed: existing signed destination, safe approval hash, alias/cross-turn replay, old unknown preservation, cancellation/revocation, overlap/concurrency, partial ACK/restart and transfer terminal');
}finally{Date.now=realNow;rmSync(home,{recursive:true,force:true})}
