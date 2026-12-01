import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ResultStore } from '../src/mcp/result-store.js';
import { RESOURCE_ACK_RESERVE_BYTES } from '../src/mcp/resource-audit-budget.js';
import { ResourceOperationScope } from '../src/mcp/resource-operation-scope.js';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const home = mkdtempSync(join(tmpdir(), 'resource-scope-'));
const realNow = Date.now; let now = 1_900_000_000_000; Date.now = () => now;
let ordinal = 0, call = 0;
const revision = record => ({ version: record.version, generationId: record.generationId });
const frame = (method = 'POST', path = '/open-apis/base/v3/bases', body = '{}') => ({
  callId: (++call).toString(16).padStart(48, '0'), command: 'base/+base-create', method,
  url: 'https://open.feishu.cn' + path, body: Buffer.from(body).toString('base64'),
});
const ack = (request, value = { code: 0, data: { app_token: 'app_component' } }) => ({
  callId: request.callId, status: 200, body: Buffer.from(JSON.stringify(value)).toString('base64'),
});
function setup(approve = async () => true) {
  const identity = { unionId: 'on_component', appId: 'cli_component', sessionId: `component-${++ordinal}` };
  const caller = { ...identity, openId: 'ou_component', turnId: 'om_component' };
  const store = new ResultStore({ pluginHome: join(home, `store-${ordinal}`), secret: 'component-only-key-'.repeat(2) });
  const rev = revision(store.put(identity, { state: 'opaque' }));
  store.claimExternalEffects(identity, rev, 'old-unknown');
  const legacy = readFileSync(store.effectPath(identity)); let active = true;
  const options = { store, identity, revision: rev, caller, approve, channelId: 'a'.repeat(64),
    assertLive: async () => { if (!active) throw new Error('component_revoked'); },
    assertAuthority() { if (!active) throw new Error('component_revoked'); } };
  const create = () => new ResourceOperationScope(options);
  return { ...options, create, legacy, revoke() { active = false; }, verifyLegacy() { assert.deepEqual(readFileSync(store.effectPath(identity)), legacy); } };
}
try {
  const context = setup(); let scope = context.create();
  const root = frame(); assert.deepEqual(await scope.begin(root), { allowed: true, capture: true });
  assert.ok(scope.read().pending); scope.acknowledge(ack(root)); assert.equal(scope.read().resourceId, 'app_component');
  scope = context.create();
  const next = frame('POST', '/open-apis/base/v3/bases/app_component/tables');
  await scope.begin(next); scope.acknowledge(ack(next, { code: 0, data: { table_id: 'tbl_component' } }));
  scope.acknowledge(ack(next, { code: 0, data: { table_id: 'tbl_component' } })); // exact ACK retry
  await assert.rejects(scope.begin({ ...next, callId: (++call).toString(16).padStart(48, '0') }), /already_attempted/);
  await assert.rejects(scope.begin({ ...frame('POST', '/open-apis/base/v3/bases/app_component/tables'), callId: root.callId }), /already_attempted/);
  await assert.rejects(scope.begin({ ...frame('GET', '/open-apis/base/v3/bases/app_component/tables'), callId: root.callId }), /already_attempted/);
  const foreignBrand = new ResourceOperationScope({ ...context, brand: 'lark' });
  await assert.rejects(foreignBrand.begin({ ...frame('POST', '/open-apis/base/v3/bases/app_component/tables'),
    url: 'https://open.larksuite.com/open-apis/base/v3/bases/app_component/tables' }), /state_invalid/);
  for (const path of ['/open-apis/base/v3/bases/app_foreign/tables', '/open-apis/base/v3/bases/app_component/roles',
    '/open-apis/base/v3/bases/app_component/tables/tbl_component/records/rec_component/share_links']) {
    await assert.rejects(scope.begin(frame('POST', path)), /outside_operation/);
  }
  await assert.rejects(scope.begin(frame('POST', '/open-apis/base/v3/bases/app_component/tables?base_token=app_foreign')), /outside_operation/);
  await assert.rejects(scope.begin(frame('POST', '/open-apis/base/v3/bases/app_component/tables?base_token=app_component&base_token=app_foreign')), /outside_operation/);
  await assert.rejects(scope.begin({ ...frame(), url: 'https://open.larksuite.com/open-apis/base/v3/bases' }), /invalid_request/);
  context.verifyLegacy();

  for (const status of [undefined, null, NaN, '200', 200.5, 0, 600]) {
    const invalidStatus = setup(), invalidScope = invalidStatus.create(), invalidRoot = frame();
    await invalidScope.begin(invalidRoot);
    assert.throws(() => invalidScope.acknowledge({ ...ack(invalidRoot), status }), /outcome_unknown/);
    assert.equal(invalidScope.read().state, 'unknown'); invalidStatus.verifyLegacy();
  }
  for (const failed of [true, 'false', 0, null]) {
    const invalidFailure = setup(), invalidScope = invalidFailure.create(), invalidRoot = frame();
    await invalidScope.begin(invalidRoot);
    assert.throws(() => invalidScope.acknowledge({ ...ack(invalidRoot), failed }), /outcome_unknown/);
    invalidFailure.verifyLegacy();
  }

  const unknown = setup(); const first = unknown.create(), rootUnknown = frame();
  await first.begin(rootUnknown);
  assert.throws(() => first.acknowledge(ack(rootUnknown, { code: 0 })), /resource_ack_required/);
  await assert.rejects(unknown.create().begin(frame()), /outcome_unknown/); unknown.verifyLegacy();

  const lost = setup(); const firstLost = lost.create(), rootLost = frame();
  await firstLost.begin(rootLost);
  await assert.rejects(lost.create().begin(frame()), /outcome_unknown/); // no ACK, new process/callId
  assert.throws(() => firstLost.acknowledge({ ...ack(rootLost), callId: 'f'.repeat(48) }), /ack_mismatch/);
  lost.verifyLegacy();

  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const concurrent = setup(async () => { enter(); await gate; return true; });
  const waiting = concurrent.create().begin(frame()); await entered;
  await assert.rejects(concurrent.create().begin(frame()), /outcome_unknown/);
  concurrent.revoke(); release(); await assert.rejects(waiting, /revoked/); concurrent.verifyLegacy();

  const partial = setup(); const partialScope = partial.create(), partialRoot = frame();
  await partialScope.begin(partialRoot);
  const write = partial.store.atomicWrite.bind(partial.store); let failOnce = true;
  partial.store.atomicWrite = (path, ...args) => {
    if (path === partialScope.path && failOnce) { failOnce = false; throw new Error('component_record_commit_failure'); }
    return write(path, ...args);
  };
  assert.throws(() => partialScope.acknowledge(ack(partialRoot)), /commit_failure/);
  partial.store.atomicWrite = write;
  partial.create().acknowledge(ack(partialRoot));
  assert.equal(partial.create().read().resourceId, 'app_component'); partial.verifyLegacy();

  for (const duringAck of [true, false]) {
    const cleanup = setup(duringAck ? async () => true : async () => false);
    cleanup.store.resourceAuditMaxBytes = RESOURCE_ACK_RESERVE_BYTES + 20000;
    const cleanupScope = cleanup.create(), cleanupRoot = frame();
    const releaseBudget = cleanupScope.budget.release.bind(cleanupScope.budget);
    cleanupScope.budget.release = () => { throw new Error('component_cleanup_crash'); };
    if (duringAck) {
      await cleanupScope.begin(cleanupRoot);
      assert.throws(() => cleanupScope.acknowledge(ack(cleanupRoot)), /cleanup_crash/);
    } else await assert.rejects(cleanupScope.begin(cleanupRoot), /cleanup_crash/);
    assert.equal(cleanupScope.budget.snapshot().reserved, 1);
    const newTurn = new ResourceOperationScope({ ...cleanup, caller: { ...cleanup.caller, turnId: 'om_after_crash' }, approve: async () => true });
    await newTurn.begin(frame()); // global budget reclaims only signed terminal evidence
    assert.equal(newTurn.budget.snapshot().reserved, 1);
    newTurn.acknowledge(ack({ callId: newTurn.read().pending.callId }));
    assert.equal(newTurn.budget.snapshot().reserved, 0);
    cleanup.verifyLegacy();
  }

  const botContext = setup();
  const bot = new ResourceOperationScope({ ...botContext, resourceIdentity: 'bot' });
  const botRoot = { ...frame(), command: 'api' }; await bot.begin(botRoot); bot.acknowledge(ack(botRoot));
  const transferPath = '/open-apis/drive/v1/permissions/app_component/members/transfer_owner?type=bitable&remove_old_owner=false&old_owner_perm=edit&stay_put=false';
  const transfer = frame('POST', transferPath, JSON.stringify({ member_type: 'openid', member_id: botContext.caller.openId }));
  await assert.rejects(bot.begin({ ...transfer, callId: (++call).toString(16).padStart(48, '0'), body: Buffer.from(JSON.stringify({member_type:'openid',member_id:'ou_foreign'})).toString('base64') }), /outside_operation/);
  await assert.rejects(bot.begin(frame('POST', transferPath.replace('app_component', 'app_foreign'), JSON.stringify({member_type:'openid',member_id:botContext.caller.openId}))), /outside_operation/);
  await assert.rejects(bot.begin(frame('POST', transferPath.replace('old_owner_perm=edit', 'old_owner_perm=full_access'), JSON.stringify({member_type:'openid',member_id:botContext.caller.openId}))), /outside_operation/);
  await bot.begin(transfer); bot.acknowledge(ack(transfer, { code: 0 }));
  assert.equal(bot.read().state, 'transferred');
  await assert.rejects(bot.begin(frame('POST', '/open-apis/base/v3/bases/app_component/tables')), /outcome_unknown/);
  botContext.verifyLegacy();

  // Actual official CLI 1.0.69 --dry-run fixture, synthetic resource/recipient.
  // Default false boolean flags are omitted by the CLI, not sent as strings.
  const cliPlan=JSON.parse(readFileSync(new URL('./fixtures/lark-transfer-owner-1.0.69.json',import.meta.url)));
  const cliBody=JSON.stringify(cliPlan.body),cliQuery=new URLSearchParams(cliPlan.params);
  const cliPath=cliPlan.url+'?'+cliQuery;
  const cliContext=setup(),cliOptions={...cliContext,resourceIdentity:'bot',caller:{...cliContext.caller,openId:cliPlan.body.member_id}};
  const cliScope=new ResourceOperationScope(cliOptions),cliRoot=frame();await cliScope.begin(cliRoot);cliScope.acknowledge(ack(cliRoot,{code:0,data:{base_token:'bas_component'}}));
  const invalidQueries=[
    new URLSearchParams({...cliPlan.params,remove_old_owner:'true'}),new URLSearchParams({...cliPlan.params,stay_put:'true'}),
    new URLSearchParams({...cliPlan.params,old_owner_perm:'full_access'}),new URLSearchParams({type:'bitable'}),
    new URLSearchParams({...cliPlan.params,remove_old_owner:'0'}),new URLSearchParams({...cliPlan.params,stay_put:''}),
    new URLSearchParams({...cliPlan.params,unknown:'false'}),new URLSearchParams({...cliPlan.params,type:'docx'}),
  ];for(const key of ['remove_old_owner','stay_put','type','old_owner_perm']){const q=new URLSearchParams(cliPlan.params);q.append(key,key==='type'?'bitable':key==='old_owner_perm'?'edit':'false');q.append(key,key==='type'?'bitable':key==='old_owner_perm'?'edit':'false');invalidQueries.push(q)}
  for(const query of invalidQueries)await assert.rejects(cliScope.begin(frame(cliPlan.method,cliPlan.url+'?'+query,cliBody)),/outside_operation/);
  await assert.rejects(cliScope.begin(frame(cliPlan.method,cliPath,JSON.stringify({...cliPlan.body,member_id:'ou_foreign'}))),/outside_operation/);
  const cliTransfer=frame(cliPlan.method,cliPath,cliBody);await cliScope.begin(cliTransfer);
  // A restart with a different syntactic encoding cannot replay an unacked transfer.
  const equivalent=cliPath+'&remove_old_owner=false&stay_put=false';
  await assert.rejects(new ResourceOperationScope(cliOptions).begin(frame(cliPlan.method,equivalent,cliBody)),/outcome_unknown/);
  cliScope.acknowledge(ack(cliTransfer,{code:0}));assert.equal(new ResourceOperationScope(cliOptions).read().state,'transferred');
  await assert.rejects(new ResourceOperationScope(cliOptions).begin(frame(cliPlan.method,equivalent,cliBody)),/outcome_unknown/);cliContext.verifyLegacy();

  // The defaulted transfer still needs approval, current authority and an ACK.
  for(const mode of ['deny','revoke','failed_ack']){
    const c=setup(),opts={...c,resourceIdentity:'bot',caller:{...c.caller,openId:cliPlan.body.member_id}},initial=new ResourceOperationScope(opts),f=frame();await initial.begin(f);initial.acknowledge(ack(f,{code:0,data:{base_token:'bas_component'}}));const child=frame('POST','/open-apis/base/v3/bases/bas_component/tables');await initial.begin(child);initial.acknowledge(ack(child,{code:0,data:{id:'tbl_component'}}));
    const nextOpts={...opts,caller:{...opts.caller,turnId:'om_transfer_next'}};
    const scoped=new ResourceOperationScope({...nextOpts,approve:async()=>{if(mode==='revoke')c.revoke();return mode!=='deny'}}),t=frame(cliPlan.method,cliPath,cliBody);
    if(mode==='deny')await assert.rejects(scoped.begin(t),/operation_denied/);
    else if(mode==='revoke')await assert.rejects(scoped.begin(t),/revoked/);
    else{await scoped.begin(t);assert.throws(()=>scoped.acknowledge({...ack(t,{code:0}),status:503}),/outcome_unknown/);await assert.rejects(new ResourceOperationScope(nextOpts).begin(frame(cliPlan.method,equivalent,cliBody)),/outcome_unknown/)}
    c.verifyLegacy();
  }

  const cancelledApproval = setup(async () => { throw new Error('component_approval_cancelled'); });
  cancelledApproval.store.resourceAuditMaxBytes = RESOURCE_ACK_RESERVE_BYTES + 10000;
  const cancelledScope = cancelledApproval.create();
  await assert.rejects(cancelledScope.begin(frame()), /approval_cancelled/);
  assert.equal(cancelledScope.read().state, 'denied');
  assert.equal(cancelledScope.budget.snapshot().reserved, 0);
  const nextTurn = new ResourceOperationScope({ ...cancelledApproval, caller: { ...cancelledApproval.caller, turnId: 'om_next' }, approve: async () => true });
  await nextTurn.begin(frame());
  assert.equal(nextTurn.budget.snapshot().reserved, 1);
  cancelledApproval.verifyLegacy();

  const stale = setup(); const staleScope = stale.create();
  stale.store.put(stale.identity, { state: 'changed' });
  await assert.rejects(staleScope.begin(frame()), /version_changed/); stale.verifyLegacy();
  assert.throws(() => new ResourceOperationScope({ ...stale, revision: stale.revision, caller: { ...stale.caller, appId: 'cli_foreign' } }), /identity_required/);
  console.log('resource scope passed: host approval, real resource ACK required, namespace/brand guards, unknown/restart/replay/half-commit, identity/revision and old unknown preservation');
} finally { Date.now = realNow; rmSync(home, { recursive: true, force: true }); }
