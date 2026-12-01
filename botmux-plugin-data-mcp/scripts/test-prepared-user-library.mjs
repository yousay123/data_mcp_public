// Run inside scripts/fenced-run.ts. These are authorization fixtures only;
// there is no database, model, Feishu business API or business-result fixture.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { requestBotmuxUserGrant } from '../src/mcp/private-botmux-user-grant.js';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
config.privateHome = process.argv[3];
const root = process.env.HOME;
const registry = join(root, 'fixture-bots.json');
config.registryPath = registry;
writeFileSync(registry, JSON.stringify([{ larkAppId: 'cli_fixture', larkAppSecret: 'fixture-app-secret', protectedResults: true, sandbox: true, allowedUsers: ['ou_fixture'] }]), { mode: 0o600 });
const tokenDir = join(root, '.botmux/data'); mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
const personPath = join(tokenDir, 'user-token-cli_fixture-ou_fixture.json');
const token = openId => ({ appId: 'cli_fixture', brand: 'feishu', openId, access_token: 'fixture-person-token', refresh_token: 'fixture-refresh-token', token_type: 'Bearer', expires_at: new Date(Date.now() + 3600_000).toISOString(), refresh_expires_at: new Date(Date.now() + 7200_000).toISOString(), scope: 'fixture-scope' });
const caller = { appId: 'cli_fixture', openId: 'ou_fixture', unionId: 'on_fixture', sessionId: 'session-fixture', turnId: 'om_fixture' };
const parentDeadline = () => Date.now() + 15_000;
let lease;
try {
 writeFileSync(join(tokenDir, 'user-token-cli_fixture-ou_owner.json'), JSON.stringify(token('ou_owner')), { mode: 0o600 });
 await assert.rejects(requestBotmuxUserGrant(config, caller, parentDeadline()), /authorization_required/);
 writeFileSync(personPath, JSON.stringify(token('ou_fixture')), { mode: 0o600 });
 lease = await requestBotmuxUserGrant(config, caller, parentDeadline());
 assert.equal(lease.appId, caller.appId); assert.equal(lease.credential, 'fixture-person-token'); lease.assertAuthority();
 rmSync(personPath);
 const until = Date.now() + 2000;
 let revoked = false;
 while (Date.now() < until && !revoked) { await new Promise(resolve => setTimeout(resolve, 25)); try { lease.assertAuthority(); } catch { revoked = true; } }
 assert.equal(revoked, true);
 console.log('prepared public host-library + actual private helper IPC passed: strict current-person fixture, no owner fallback, grant, live revoke; no network/business action');
} finally { lease?.release(); rmSync(registry, { force: true }); rmSync(personPath, { force: true }); rmSync(join(tokenDir, 'user-token-cli_fixture-ou_owner.json'), { force: true }); }
