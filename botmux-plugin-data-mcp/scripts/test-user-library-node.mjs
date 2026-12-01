// Run with Node after build:user-library. A Bun-only smoke masks CJS/ESM errors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestBotmuxUserGrant } from '../src/mcp/private-botmux-user-grant.js';

assert.equal(process.release.name, 'node', 'this regression must execute the Node helper');
assert.equal(process.env.BOTMUX_FENCED_RUN, '1', 'host-library smoke requires fenced HOME');
const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const receipt = JSON.parse(readFileSync(join(plugin, 'build/user-library/build-receipt.json')));
const bytes = readFileSync(join(plugin, 'build/user-library', receipt.file));
const sha = value => createHash('sha256').update(value).digest('hex');
assert.equal(sha(bytes), receipt.sha256);
const root = mkdtempSync(join(tmpdir(), 'node-user-library-'));
const privateHome = join(root, 'private'); mkdirSync(privateHome, { mode: 0o700 });
const registryPath = join(root, 'bots.json'); writeFileSync(registryPath, '[]', { mode: 0o600 });
const caller = { appId: 'cli_component', openId: 'ou_component', unionId: 'on_component',
  turnId: 'om_component', sessionId: 'component-only' };
const configFor = value => {
  const librarySha256 = sha(value), libraryFile = `botmux-user-library-${librarySha256}.mjs`;
  writeFileSync(join(privateHome, libraryFile), value, { mode: 0o400 });
  return { version: 1, authSource: 'botmux-user', resourceIdentity: 'bot', privateHome,
    libraryFile, librarySha256, registryPath, cliBinary: '/bin/echo', allowedAppIds: [caller.appId], brand: 'feishu' };
};
const loader = new URL('../src/private-tools/user-credential.js', import.meta.url).href;
const smoke = config => {
  const program = `import {loadBotmuxUserDependencies} from ${JSON.stringify(loader)};
    try {
    const deps=await loadBotmuxUserDependencies(${JSON.stringify(config)});
    for(const name of ['load','register','token','scopedToken','authState','resolve','native','confirm','tenant'])
      if(typeof deps[name]!=='function')throw new Error('missing_export');
    process.stdout.write('library_loaded');
    } catch(error) {process.stderr.write(error.message);process.exitCode=1;}`;
  return execFileSync(process.execPath, ['--input-type=module', '--eval', program], {
    env: { ...process.env, HOME: root, BOTS_CONFIG: registryPath }, encoding: 'utf8', timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
};
try {
  const config = configFor(bytes);
  assert.equal(smoke(config), 'library_loaded');
  // Empty fake registry rejects before actor lookup/TAT. The real Node IPC
  // helper must get past import and report that policy rejection precisely.
  await assert.rejects(requestBotmuxUserGrant(config, caller, Date.now() + 10000),
    { message: 'protected_tool_user_policy_denied' });
  // Removing only the compatibility banner must reproduce the runtime error.
  const mutant = configFor(bytes.subarray(bytes.indexOf(10) + 1));
  assert.throws(() => smoke(mutant), error =>
    String(error.stderr) === 'protected_tool_host_library_unavailable');
  await assert.rejects(requestBotmuxUserGrant(mutant, caller, Date.now() + 10000),
    { message: 'protected_tool_host_library_unavailable' });
  console.log(JSON.stringify({ suite: 'user-library-node', passed: 4, mutationKilled: true,
    runtime: process.version, librarySha256: receipt.sha256, realHelperIpc: true,
    credentialCalls: 0, networkCalls: 0, businessCalls: 0 }));
} finally { rmSync(root, { recursive: true, force: true }); }
