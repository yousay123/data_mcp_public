import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const root = mkdtempSync(join(tmpdir(), 'refresh-receipt-'));
const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
// Independent synthetic snapshot: fixed future clock and three generated rows.
const success = { status: 'success', version: '20990102T030405Z-0123abcd',
  partition: '20990101', row_count: Array.from({ length: 3 }).length,
  catalog_sha256: 'ab'.repeat(32), source_table: 'synthetic.dictionary' };
let upstream = success;
const requests = [];
const service = createServer(async (req, res) => {
  let input = ''; for await (const part of req) input += part;
  requests.push({ path: req.url, body: JSON.parse(input) });
  res.writeHead(200, { 'content-type': 'application/json' });
  const response = JSON.stringify({ ...upstream, rows: ['PRIVATE_ROW'], message: 'PRIVATE_ERROR',
    audit_context: { task_id: 'PRIVATE_UPSTREAM_ECHO' } });
  // Reverse completion order to exercise per-call trusted context isolation.
  if (requests.at(-1).body.caller_task_id === 'synthetic_slow') {
    setTimeout(() => res.end(response), 30);
  } else res.end(response);
});
await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('DATA_MCP_') || key === 'KSHER_AGENT_DATA_MCP_ENV_FILE') delete env[key];
Object.assign(env, { BOTMUX_SESSION_ID: 'synthetic_refresh_session', BOTMUX_PLUGIN_HOME: root,
  DATA_MCP_MODEL_MODE: 'dual', DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only',
  DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
  DATA_MCP_SERVICE_BASE_URL: `http://127.0.0.1:${service.address().port}` });
const child = spawn(process.execPath, [process.env.DATA_MCP_TEST_SERVER_ENTRY || join(pluginRoot, 'dist/mcp/server.js')],
  { cwd: pluginRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
let buffer = '', stderr = '', sequence = 0;
const pending = new Map();
child.stdout.setEncoding('utf8');
child.stdout.on('data', data => {
  buffer += data;
  for (;;) {
    const end = buffer.indexOf('\n'); if (end < 0) break;
    const reply = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
    pending.get(reply.id)?.(reply); pending.delete(reply.id);
  }
});
child.stderr.on('data', data => { stderr += data; });
const exited = new Promise(resolve => child.once('close', resolve));
const caller = { requestUserOpenId: 'ou_synthetic', requestUserUnionId: 'on_synthetic',
  requestLarkAppId: 'cli_synthetic', callerSource: 'schedule_creator', senderType: 'user',
  taskId: 'synthetic_refresh', turnId: 'schedule:synthetic_refresh:synthetic',
  capturedAt: '2099-01-02T03:04:05.000Z' };
function call(identity = caller) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('synthetic_refresh_rpc_timeout')), 10000);
    pending.set(id, value => { clearTimeout(timer); resolve(value); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'refresh_metadata_snapshot', arguments: {}, _meta: { botmuxTrustedCaller: identity } } }) + '\n');
  });
}
const body = reply => JSON.parse(reply.result.content[0].text);
try {
  const good = body(await call());
  assert.deepEqual({ ...good, audit_context: undefined }, { ...success, audit_context: undefined });
  assert.equal(good.audit_context.task_id, caller.taskId);
  assert.equal(good.audit_context.turn_id, caller.turnId);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/agent/refresh-metadata-snapshot');
  assert.equal(requests[0].body.caller_task_id, caller.taskId);
  upstream = { status: 'error', error_code: 'metadata_snapshot_refresh_in_progress' };
  const failed = body(await call());
  assert.equal(failed.status, 'error'); assert.equal(failed.error_code, upstream.error_code);
  assert.equal(failed.audit_context.task_id, caller.taskId);
  const before = requests.length;
  const denied = body(await call({ ...caller, callerSource: 'user_message', turnId: 'om_synthetic' }));
  assert.equal(denied.status, 'validation_error');
  assert.equal(denied.error_code, 'metadata_snapshot_schedule_identity_required');
  assert.equal(requests.length, before);
  upstream = { ...success, row_count: '3' };
  const malformed = body(await call());
  assert.equal(malformed.status, 'unknown');
  assert.equal(malformed.error_code, 'metadata_snapshot_receipt_invalid');
  assert(!Object.hasOwn(malformed, 'version'));
  upstream = { status: 'error', error_code: 'PRIVATE_DYNAMIC_DIAGNOSTIC' };
  const unapprovedError = body(await call());
  assert.equal(unapprovedError.error_code, 'metadata_snapshot_refresh_error');
  upstream = { status: 'unknown' };
  const unknown = body(await call());
  assert.equal(unknown.status, 'unknown');
  assert(!Object.hasOwn(unknown, 'version'));
  upstream = success;
  const concurrent = await Promise.all(['slow', 'fast'].map(suffix => call({ ...caller,
    taskId: `synthetic_${suffix}`, turnId: `schedule:synthetic_${suffix}:synthetic`,
  }).then(body)));
  assert.deepEqual(concurrent.map(value => value.audit_context.task_id),
    ['synthetic_slow', 'synthetic_fast']);
  assert.deepEqual(concurrent.map(value => value.audit_context.turn_id),
    ['schedule:synthetic_slow:synthetic', 'schedule:synthetic_fast:synthetic']);
  assert(concurrent.every(value => value.status === 'success'));
  for (const reply of [good, failed, denied]) for (const marker of ['PRIVATE_ROW', 'PRIVATE_ERROR', 'PRIVATE_UPSTREAM_ECHO', 'on_synthetic']) {
    assert(!JSON.stringify(reply).includes(marker));
  }
  child.stdin.end(); assert.equal(await exited, 0);
  assert(!stderr.includes('PRIVATE_ROW'));
  console.log('refresh MCP integration passed: success/error/unknown/malformed receipts, schedule guard, concurrent caller isolation, no private text echo');
} finally {
  child.kill(); service.closeAllConnections(); await new Promise(resolve => service.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
