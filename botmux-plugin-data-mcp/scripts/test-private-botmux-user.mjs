import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RESULT_WORKER_TIMEOUT_MS } from '../src/result-agent/execution-budget.js';
import { openBotmuxUserLease } from '../src/private-tools/user-credential.js';
import { validatePrivateToolConfiguration, privateToolCaller, readPrivateToolConfiguration, createPrivateToolBroker, privateToolForCurrentCall } from '../src/mcp/private-lark-tools.js';
const root = mkdtempSync(join(tmpdir(), 'private-botmux-user-'));
const config = validatePrivateToolConfiguration({ version: 1, authSource: 'botmux-user', libraryFile: 'botmux-user-library-' + 'a'.repeat(64) + '.mjs', librarySha256: 'a'.repeat(64), registryPath: '/fixture/bots.json', cliBinary: '/bin/echo', allowedAppIds: ['cli_fixture'] });
const caller = { appId: 'cli_fixture', openId: 'ou_fixture', unionId: 'on_fixture', sessionId: 'session-fixture', turnId: 'om_fixture' };
const meta = { botmuxTrustedCaller: { requestLarkAppId: caller.appId, requestUserOpenId: caller.openId, requestUserUnionId: caller.unionId, sessionId: caller.sessionId, turnId: caller.turnId, senderType: 'user', hostCapabilities: ['result_delivery_receipt_only_v1'] } };
const base = { larkAppId: caller.appId, larkAppSecret: 'fixture-app-secret', protectedResults: true, sandbox: true };
const deadline = () => Date.now() + 20_000;
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const setup = () => {
 let cfg = { ...base }, auth = 'authorized', tokens = 0;
 const deps = { load: () => [cfg], register: () => {}, native: p => p?.capabilities === 'machine-only',
   token: async (app, secret, brand, openId) => { assert.equal(app, caller.appId); assert.equal(secret, base.larkAppSecret); assert.equal(openId, caller.openId); tokens++; return 'fixture-person-grant'; },
   authState: (app, brand, openId) => { assert.equal(app, caller.appId); assert.equal(openId, caller.openId); return { state: auth }; },
   resolve: async input => { assert.equal(input.openId, caller.openId); assert.equal(input.delegated, false); return { ok: true, appId: input.bot.larkAppId, credential: await input.botAppToken(input.openId) }; } };
 return { deps, cfg: patch => { cfg = { ...cfg, ...patch }; }, auth: state => { auth = state; }, tokens: () => tokens };
};
try {
 assert.equal(privateToolCaller(meta, caller.sessionId, config).openId, caller.openId);
 for (const patch of [{ senderType: 'bot' }, { source: 'schedule_creator' }, { hostCapabilities: [] }, { requestLarkAppId: 'cli_other' }, { sessionId: 'other' }]) {
  assert.equal(privateToolCaller({ botmuxTrustedCaller: { ...meta.botmuxTrustedCaller, ...patch } }, caller.sessionId, config), null);
 }
 assert.throws(() => validatePrivateToolConfiguration({ ...config, machineToken: 'unexpected-secret' }), /configuration_invalid/);
 const privateDir = join(root, 'private'); mkdirSync(privateDir, { mode: 0o700 });
 writeFileSync(join(privateDir, 'mcp.json'), JSON.stringify({ server: { env: { DATA_MCP_PRIVATE_LARK_CONFIG: JSON.stringify(config) } } }), { mode: 0o600 });
 assert.equal((await readPrivateToolConfiguration({ BOTMUX_PLUGIN_HOME: root })).authSource, 'botmux-user');
 const botMode = setup(); let tenantCalls = 0, personCalls = 0;
 botMode.deps.resolve = async () => { personCalls++; throw new Error('no personal resolver in bot mode'); };
 botMode.deps.tenant = async app => { assert.equal(app, caller.appId); tenantCalls++; return 'component-tenant-grant'; };
 botMode.deps.confirm = async request => { assert.equal(request.action, 'check'); assert.deepEqual(request.caller, caller); return true; };
 botMode.auth('needs-login');
 const botLease = await openBotmuxUserLease({ ...config, resourceIdentity: 'bot' }, caller, deadline(), botMode.deps);
 assert.equal(botLease.mode, 'bot'); assert.equal(botLease.appId, caller.appId); assert.equal(botLease.credential, 'component-tenant-grant');
 assert.equal(tenantCalls, 1); assert.equal(personCalls, 0); botLease.assertAuthority();
 botMode.cfg({ protectedResults: false }); assert.throws(botLease.assertAuthority, /authority_revoked/);
 const deniedBot = setup(); deniedBot.deps.tenant = async () => { throw new Error('must not mint before current actor'); }; deniedBot.deps.confirm = async () => false;
 await assert.rejects(openBotmuxUserLease({ ...config, resourceIdentity: 'bot' }, caller, deadline(), deniedBot.deps), /authority_revoked/);
 let leaseNow = 1_900_000_000_000, checkDeadline;
 const timedBot = setup(); timedBot.auth('needs-login');
 timedBot.deps.confirm = async request => { checkDeadline = request.deadlineMs; assert(request.deadlineMs <= leaseNow + 300000); leaseNow += 30000; return true; };
 timedBot.deps.tenant = async () => { leaseNow += 30000; return 'component-bot'; };
 const taskDeadline = leaseNow + RESULT_WORKER_TIMEOUT_MS;
 const bounded = await openBotmuxUserLease({ ...config, resourceIdentity: 'bot' }, caller, taskDeadline, timedBot.deps, () => leaseNow);
 assert.equal(bounded.expiresAt, checkDeadline); assert(bounded.expiresAt < taskDeadline); assert(bounded.expiresAt > leaseNow);
 leaseNow = bounded.expiresAt; assert.throws(bounded.assertAuthority, /authority_revoked|deadline/);
 const expiredWait = setup(); let unusedTenant = 0;
 expiredWait.deps.confirm = async request => { leaseNow = request.deadlineMs; return true; };
 expiredWait.deps.tenant = async () => { unusedTenant++; return 'must-not-use'; };
 await assert.rejects(openBotmuxUserLease({ ...config, resourceIdentity: 'bot' }, caller, leaseNow + RESULT_WORKER_TIMEOUT_MS, expiredWait.deps, () => leaseNow), /authority_revoked|deadline/);
 assert.equal(unusedTenant, 0);
 const s = setup(); const lease = await openBotmuxUserLease(config, caller, deadline(), s.deps);
 assert.equal(lease.credential, 'fixture-person-grant'); assert.equal(s.tokens(), 1); lease.assertAuthority();
 s.auth('needs-login'); assert.throws(lease.assertAuthority, /authority_revoked/);
 for (const patch of [{ protectedResults: false }, { apiOnly: true }, { larkToolBinding: false }, { sandbox: false }, { triggerUserAuth: { capabilities: 'machine-only' } }]) {
  const scenario = setup(); scenario.cfg(patch); await assert.rejects(openBotmuxUserLease(config, caller, deadline(), scenario.deps), /policy_denied/); assert.equal(scenario.tokens(), 0);
 }
 const foreign = setup(); foreign.deps.resolve = input => input.botAppToken('ou_foreign');
 await assert.rejects(openBotmuxUserLease(config, caller, deadline(), foreign.deps), /identity_required/); assert.equal(foreign.tokens(), 0);
 const drift = setup(), driftLease = await openBotmuxUserLease(config, caller, deadline(), drift.deps); drift.cfg({ triggerUserAuth: { credentialSource: 'platform' } }); assert.throws(driftLease.assertAuthority, /authority_revoked/);
 const wait = deferred(), cancel = setup(), controller = new AbortController();
 cancel.deps.resolve = () => wait.promise;
 const pending = openBotmuxUserLease(config, caller, deadline(), cancel.deps, Date.now, controller.signal); controller.abort(); wait.resolve({ ok: true, appId: caller.appId, credential: 'fixture' });
 await assert.rejects(pending, /authority_revoked/);
 const platform = setup(); platform.deps.resolve = async () => ({ ok: true, issuer: 'platform', appId: 'cli_platform', credential: 'fixture-platform-user' }); platform.auth('needs-login');
 assert.equal((await openBotmuxUserLease(config, caller, deadline(), platform.deps)).appId, 'cli_platform'); assert.equal(platform.tokens(), 0);
 const unknown = setup(); unknown.deps.resolve = async () => ({ ok: false, reason: 'bot_app_missing' });
 await assert.rejects(openBotmuxUserLease(config, caller, deadline(), unknown.deps), /authorization_required/);
 let released = 0;
 const b = createPrivateToolBroker({ configuration: Promise.resolve(config), sessionId: caller.sessionId, pluginHome: root, mode: () => 'dual',
  grant: async () => ({ appId: caller.appId, credential: 'fixture', expiresAt: deadline(), assertAuthority() {}, release() { released++; } }),
  execute: async input => { await input.credential(); input.record('running'); input.record('completed'); return { exitCode: 0, stdout: '{}', stderr: '', effectsPossible: true }; } });
 await b.run({ id: 1, params: { _meta: meta } }, async () => assert.equal((await privateToolForCurrentCall()({ callId: 'lease', args: ['base', '--help'], deadlineMs: deadline() })).exitCode, 0));
 assert.equal(released, 1);
 console.log('botmux-user private adapter passed: explicit config, host-only descriptor, caller/profile binding, current-person resolver, no owner/native fallback, policy/auth revoke, pending cancellation and lease release');
} finally { rmSync(root, { recursive: true, force: true }); }
