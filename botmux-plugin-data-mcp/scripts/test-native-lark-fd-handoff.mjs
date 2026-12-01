// Actual Mac/Linux isolated process -> official Transport extension -> fd3 ->
// actual scope/store. Only the HTTP provider and human decision are fake.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ResultStore } from '../src/mcp/result-store.js';
import { ResourceOperationScope } from '../src/mcp/resource-operation-scope.js';
import { createNativeLarkControl } from '../src/mcp/native-lark-control.js';
import { runIsolated } from '../src/mcp/private-lark-executor.js';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const componentBinary = resolve(process.argv[2] || '');
if (!process.argv[2] || !existsSync(componentBinary)) throw new Error('compiled_component_binary_required');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'lark-fd-handoff-')));
let ordinal = 0;
function setup(approve = async () => true, wrongNonce = false) {
  const local = join(home, String(++ordinal)); mkdirSync(local, { mode: 0o700 });
  const cliRoot = join(local, 'cli'); mkdirSync(cliRoot, { mode: 0o700 });
  const binary = join(cliRoot, 'component.test'); copyFileSync(componentBinary, binary); chmodSync(binary, 0o500);
  const identity = { appId: 'cli_component', unionId: 'on_component', sessionId: 'component-session' };
  const store = new ResultStore({ pluginHome: local, secret: 'component-only-binding-key-'.repeat(2) });
  const record = store.put(identity, { state: 'opaque' });
  const revision = { generationId: record.generationId, version: record.version };
  store.claimExternalEffects(identity, revision, 'old-unknown');
  const original = readFileSync(store.effectPath(identity));
  const nonce = randomBytes(32).toString('hex'), deadline = Date.now() + 15_000;
  let live = true;
  const check = () => { if (!live) throw new Error('component_revoked'); };
  const scope = new ResourceOperationScope({ store, identity, revision,
    caller: { ...identity, openId: 'ou_component', turnId: 'om_component' },
    channelId: createHash('sha256').update(nonce).digest('hex'), approve, assertAuthority: check, assertLive: async () => check() });
  const control = createNativeLarkControl({ nonce, scope, check, deadlineMs: deadline });
  return { cliRoot, scope, revoke() { live = false; }, control, verify() { assert.deepEqual(readFileSync(store.effectPath(identity)), original); },
    run: () => runIsolated(binary, ['-test.run=^TestFDComponentHelper$'], {
      HOME: cliRoot, TMPDIR: cliRoot, TMP: cliRoot, TEMP: cliRoot, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
      DATA_MCP_COMPONENT_HELPER: '1', DATA_MCP_TOOL_CONTROL_FD: '3',
      DATA_MCP_TOOL_CONTROL_NONCE: wrongNonce ? 'f'.repeat(64) : nonce, DATA_MCP_TOOL_CONTROL_DEADLINE: String(deadline),
    }, cliRoot, check, 12_000, control),
  };
}
try {
  let approvals = 0;
  const success = setup(async () => { approvals++; return true; });
  const result = await success.run();
  assert.equal(result.exitCode, 0, result.stderr + result.stdout);
  assert.equal(approvals, 1); assert.equal(success.scope.read().resourceId, 'app_component');
  assert.equal(success.scope.read().pending, null); assert.ok(existsSync(join(success.cliRoot, 'component-dispatched'))); success.verify();
  const wrong = setup(async () => { throw new Error('must not authorize'); }, true);
  assert.notEqual((await wrong.run()).exitCode, 0);
  assert.equal(existsSync(join(wrong.cliRoot, 'component-dispatched')), false); wrong.verify();
  const denied = setup(async () => false);
  assert.notEqual((await denied.run()).exitCode, 0);
  assert.equal(existsSync(join(denied.cliRoot, 'component-dispatched')), false); denied.verify();
  let enter, release;
  const entered = new Promise(resolveEnter => { enter = resolveEnter; }), gate = new Promise(resolveGate => { release = resolveGate; });
  const cancelled = setup(async () => { enter(); await gate; return true; });
  const pending = cancelled.run(); await entered; cancelled.revoke();
  await assert.rejects(pending, /authority_revoked/); release(); await cancelled.control.drain();
  assert.equal(existsSync(join(cancelled.cliRoot, 'component-dispatched')), false); cancelled.verify();
  console.log('native fd handoff passed: real isolated process/transport/controller/scope, exact ACK, nonce, denial and cancellation; no HTTP provider calls');
} finally { rmSync(home, { recursive: true, force: true }); }
