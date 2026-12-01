// Actual official CLI with private Transport/Credential extensions. A fake
// lease has insufficient scopes; the controller denies every HTTP request.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { executePrivateLarkTool } from '../src/mcp/private-lark-executor.js';
import { verifiedNativeGuard } from '../src/mcp/verified-native-guard.js';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
if (!process.argv[2]) throw new Error('guard_binary_required');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'guard-preflight-')));
try {
  const privateHome = join(home, 'private'); mkdirSync(privateHome, { mode: 0o700 });
  const file = 'native-guard', path = join(privateHome, file);
  copyFileSync(resolve(process.argv[2]), path); chmodSync(path, 0o500);
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  const guardedCli = { privateHome, file, sha256 };
  assert.equal(verifiedNativeGuard(guardedCli), path);
  assert.throws(() => verifiedNativeGuard({ ...guardedCli, sha256: '0'.repeat(64) }), /guard_integrity/);
  chmodSync(path, 0o700); // owner-writable is private, but group/other is forbidden
  chmodSync(path, 0o555); assert.throws(() => verifiedNativeGuard(guardedCli), /guard_integrity/); chmodSync(path, 0o500);
  let dispatch = 0, approvals = 0;
  const input = { readOnly: true, guardedCli, scratchRoot: join(home, 'scratch'),
    binding: { realBinary: '/bin/echo', appId: 'cli_component', brand: 'feishu', defaultAs: 'user' },
    request: { args: ['base', '+base-create', '--name', 'component'], deadlineMs: Date.now() + 15000 },
    assertAuthority() {},
    // Parser fixture only. Scope enforcement below runs in the actual CLI.
    readHelp: command => command.length === 0 ? 'Usage:\n  lark-cli [command]\nAvailable Commands:\n  base  Base\nFlags:\n  --help  Help\n' : command.length === 1
      ? 'Usage:\n  lark-cli base [command]\nAvailable Commands:\n  +base-create  Create\nFlags:\n  --help  Help\n'
      : 'Usage:\n  lark-cli base +base-create\nRisk: write\nFlags:\n  --name string  Name\n  --help  Help\n',
    credential: async () => ({ appId: 'cli_component', credential: 'component-not-a-token', scopes: ['component:read'],
      expiresAt: Date.now() + 10000, confirmOperation: async () => { approvals++; return false; }, assertLiveAuthority: async () => {} }),
  };
  // A tiny real-scope-compatible factory: all actual pre-HTTP requests denied.
  input.createResourceScope = options => ({ ...options, recoverStoredAcknowledgement() {},
    begin(frame) { assert.equal(frame.command, 'base/+base-create'); dispatch++; throw new Error('component_http_denied'); }, acknowledge() { throw new Error('component_http_denied'); } });
  const result = await executePrivateLarkTool(input);
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.effectsPossible, false);
  assert.equal(approvals, 0); assert.equal(dispatch, 0, 'official scope preflight must precede HTTP dispatch');
  assert.match(result.stdout + result.stderr, /scope|permission/i);
  await assert.rejects(executePrivateLarkTool({ ...input, request: { ...input.request, deadlineMs: Date.now() + 10000 },
    credential: async () => ({ appId: 'cli_component', credential: 'component-not-a-token', scopes: [] }) }), /resource_authority_required/);
  const bot = await executePrivateLarkTool({ ...input, binding: { ...input.binding, resourceIdentity: 'bot' },
    request: { ...input.request, args: [...input.request.args, '--as', 'bot'], deadlineMs: Date.now() + 10000 },
    credential: async () => ({ mode: 'bot', appId: 'cli_component', credential: 'component-not-a-token', expiresAt: Date.now() + 10000,
      confirmOperation: async () => false, assertLiveAuthority: async () => {} }) });
  assert.notEqual(bot.exitCode, 0); assert.equal(dispatch, 1, 'bot token must reach private pre-HTTP controller, which refuses external HTTP');
  await assert.rejects(executePrivateLarkTool({ ...input, binding: { ...input.binding, resourceIdentity: 'bot' },
    request: { ...input.request, args: [...input.request.args, '--as', 'user'], deadlineMs: Date.now() + 10000 } }), /user_identity_required/);
  console.log('native preflight passed: pinned executable, actual user scope preflight before HTTP, explicit bot TAT reaches denying controller, identity fallback and missing authority denied');
} finally { rmSync(home, { recursive: true, force: true }); }
