// Real policy/broker/parser/executor, fake CLI and credentials; no model or API.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ResultStore } from '../src/mcp/result-store.js';
const { resultExternalToolPolicy } = await import(process.env.DATA_MCP_READONLY_POLICY_ENTRY || new URL('../src/mcp/external-tool-policy.js', import.meta.url));
const { executePrivateLarkTool } = await import(process.env.DATA_MCP_READONLY_EXECUTOR_ENTRY || new URL('../src/mcp/private-lark-executor.js', import.meta.url));
import { createPrivateToolBroker, privateToolForCurrentCall, validatePrivateToolConfiguration, PRIVATE_LARK_CAPABILITY } from '../src/mcp/private-lark-tools.js';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const root = mkdtempSync(join(tmpdir(), 'external-readonly-'));
const realNow = Date.now;
let now = 1_900_000_000_000, grants = 0, runs = 0, nextId = 0;
Date.now = () => now;
const identity = { unionId: 'on_component', appId: 'cli_component', sessionId: 'session-component' };
const options = { pluginHome: root, secret: 'component-only-secret-'.repeat(2) };
const store = new ResultStore(options);
const revision = value => ({ version: value.version, generationId: value.generationId });
let rev = revision(store.put(identity, { state: 'opaque-component' }));
store.claimExternalEffects(identity, rev, 'old-unresolved');
const effectPath = store.effectPath(identity), originalEffect = readFileSync(effectPath);
const config = validatePrivateToolConfiguration({ version: 1, authSource: 'botmux-user', librarySha256: 'a'.repeat(64),
  libraryFile: `botmux-user-library-${'a'.repeat(64)}.mjs`, registryPath: '/component/registry',
  cliBinary: '/bin/echo', allowedAppIds: [identity.appId] });
const request = (patch = {}) => ({ id: ++nextId, params: { _meta: { botmuxTrustedCaller: {
  senderType: 'user', requestUserOpenId: 'ou_component', requestUserUnionId: identity.unionId,
  requestLarkAppId: identity.appId, sessionId: identity.sessionId, turnId: 'om_component',
  hostCapabilities: ['result_delivery_receipt_only_v1'], ...patch } } } });
const rootHelp = 'Usage:\n  lark-cli [command]\nAvailable Commands:\n  api  API\n  fetch  Read\n  mutate  Write\n  mystery  Unknown\nFlags:\n  --help  Help\n  --format string  Format\n';
const help = command => command.length ? `Usage:\n  lark-cli ${command[0]} METHOD PATH\n${command[0] === 'mystery' ? '' : `Risk: ${command[0] === 'mutate' ? 'write' : 'read'}\n`}Flags:\n  --help  Help\n  --dry-run  Preview\n  --jq string  Filter\n  --data string  Body\n` : rootHelp;
const makeBroker = (grantHook = async () => {}) => createPrivateToolBroker({ configuration: Promise.resolve(config),
  sessionId: identity.sessionId, pluginHome: root, mode: () => 'dual', grant: async () => {
    grants++; await grantHook(); return { appId: identity.appId, credential: 'component-only-ticket', expiresAt: now + 10_000 };
  }, execute: input => executePrivateLarkTool({ ...input, readHelp: help,
    run: async (_binary, args) => { runs++; assert.ok(args.includes('GET') || args.includes('HEAD') || args.includes('fetch'));
      return { exitCode: 0, stdout: '{}', stderr: '' }; } }) });
const invoke = async (args, broker = makeBroker(), patch) => broker.run(request(patch), async () => {
  const execute = privateToolForCurrentCall();
  if (!execute) return undefined;
  const policy = resultExternalToolPolicy(new ResultStore(options), identity, rev, { recover: true });
  assert.equal(policy.blocked, true);
  const result = await policy.wrap(execute)({ args, callId: `call-${++nextId}`, deadlineMs: now + 10_000, readOnly: false });
  assert.equal(policy.complete(), true);
  assert.deepEqual(readFileSync(effectPath), originalEffect);
  return result;
});
try {
  for (const args of [['api', 'GET', '/open-apis/component/items'], ['--format', 'json', 'api', 'HEAD', '/open-apis/component/items'], ['fetch']]) {
    assert.equal((await invoke(args)).exitCode, 0);
  }
  assert.equal(runs, 3);
  for (const args of [['mutate'], ['mystery'], ['mutate', '--dry-run'], ['api', 'POST', '/open-apis/component/items'],
    ['--format', 'json', 'api', 'DELETE', '/open-apis/component/items'], ['api', 'PATCH', '/open-apis/component/items', '--jq', '.data'],
    ['api', 'GET', '/open-apis/component/items', '--', '--method=POST']]) {
    const before = grants;
    const result = await invoke(args);
    assert.equal(result.exitCode, 77); assert.equal(result.effectsPossible, false);
    assert.equal(grants, before, 'write/unknown must fail before credentials');
    assert.equal(runs, 3);
  }
  for (const args of [['--format', 'json', 'api', 'GET', '/open-apis/auth/v3/tenant_access_token/internal'],
    ['--format', 'json', 'api', 'GET', '/open-apis/authen/v1/user_info/../oauth/token']]) {
    const before = grants; assert.equal((await invoke(args)).exitCode, 77); assert.equal(grants, before);
  }
  assert.equal(await invoke(['fetch'], makeBroker(), { senderType: 'bot' }), undefined);
  assert.throws(() => resultExternalToolPolicy(store, { ...identity, appId: 'cli_foreign' }, rev), /version_changed/);
  assert.equal(resultExternalToolPolicy(store, identity, rev).wrap(async () => { throw new Error('unsafe-generic-callback'); }), undefined);
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const broker = makeBroker(async () => { enter(); await gate; });
  const pending = invoke(['fetch'], broker); await entered;
  rev = revision(store.put(identity, { state: 'new-generation' })); release();
  // The outer helper may fail its final revision assertion, but must not run.
  await assert.rejects(pending, /version_changed/);
  assert.equal(runs, 3); assert.deepEqual(readFileSync(effectPath), originalEffect);
  now += 20_000;
  assert.equal((await invoke(['fetch'])).exitCode, 0);
  assert.deepEqual(readFileSync(effectPath), originalEffect);
  console.log('readonly recovery passed: enforced broker/executor restriction, flags/methods, no credential on denial, identity/revision guards, restart and old unknown preserved');
} finally { Date.now = realNow; rmSync(root, { recursive: true, force: true }); }
