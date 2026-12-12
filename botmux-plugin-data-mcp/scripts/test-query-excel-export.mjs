import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { prepareQueryExcelExport } from '../src/mcp/query-excel-export.js';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'query-excel-export-')));
const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const hash = value => createHash('sha256').update(value).digest('hex');
const caller = { source: 'gateway_meta', senderType: 'user', requestUserUnionId: 'on_export', requestUserOpenId: 'ou_export', requestLarkAppId: 'cli_export', turnId: 'om_export', hostCapabilities: ['result_delivery_v1'] };
const args = { sql: 'SELECT synthetic_value', query_plan_id: 'plan_export' };
let seq = 0;
let runs = 0;
const children = [];
const sessions = [];
const workbook = join(root, 'expected.xlsx');
const python = process.env.DATA_MCP_TEST_PYTHON || 'python3';
const generated = spawnSync(python, ['-c', `import sys\nsys.path.insert(0,${JSON.stringify(dirname(pluginRoot) + '/src')})\nfrom pathlib import Path\nfrom ksher_agent_data_mcp.export import build_xlsx_bytes\nfrom zipfile import ZipFile\nfrom xml.etree import ElementTree as E\np=Path(sys.argv[1]);p.write_bytes(build_xlsx_bytes([{'name':'synthetic_value','type':'String'}],[{'synthetic_value':'PRIVATE_EXPORT_ROW_A'},{'synthetic_value':'PRIVATE_EXPORT_ROW_B'}]))\nwith ZipFile(p) as z:\n r=E.fromstring(z.read('xl/worksheets/sheet1.xml'));assert len(r.findall('.//{*}sheetData/{*}row'))==3\n`, workbook], { encoding: 'utf8' });
assert.equal(generated.status, 0, generated.stderr);
const bytes = readFileSync(workbook);
function setup(filename = 'synthetic.xlsx') {
  const pluginHome = join(root, `home-${++seq}`); mkdirSync(pluginHome, { mode: 0o700 });
  const exportRoot = join(root, `exports-${seq}`); mkdirSync(exportRoot, { mode: 0o700 });
  const id = `export-${randomUUID().replaceAll('-', '')}`;
  const directory = join(exportRoot, id); mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, filename); writeFileSync(path, bytes, { mode: 0o600 });
  const expires = new Date(Date.now() + 60000).toISOString();
  const receipt = { schema_version: 1, status: 'complete', export_id: id, filename, file_bytes: bytes.length, file_sha256: hash(bytes), row_count: 2, union_id: caller.requestUserUnionId, lark_app_id: caller.requestLarkAppId, session_id: 'session_export', turn_id: caller.turnId, sender_type: 'user', requested_sql_sha256: hash(args.sql), truncated: false, file_expires_at: expires, source_version: 'synthetic-v1' };
  const receiptPath = join(directory, 'receipt.json');
  const body = { status: 'success', rows: [{ secret: 'MUST_NEVER_ESCAPE' }], file: { path, export_id: id, filename, bytes: bytes.length, sha256: hash(bytes), row_count: 2, expires_at: expires }, receipt: { path: receiptPath } };
  const persist = () => writeFileSync(receiptPath, JSON.stringify(receipt), { mode: 0o600 }); persist();
  const input = { caller, args: { ...args, filename }, sessionId: 'session_export', pluginHome, exportRoot, protectedDelivery: false, execute: async () => { runs++; return body; } };
  return { input, body, receipt, persist };
}
const safeContent = result => {
  const text = JSON.stringify(result.content);
  for (const forbidden of ['PRIVATE_EXPORT_ROW', 'MUST_NEVER_ESCAPE', 'row_count', 'rows', root]) assert(!text.includes(forbidden));
};
let service;
try {
  const good = setup();
  const result = await prepareQueryExcelExport(good.input); safeContent(result);
  const delivery = result._meta.botmuxHostDelivery;
  assert.equal(delivery.readPolicy, undefined); assert.equal(delivery.files.length, 1);
  assert.equal(delivery.files[0].name, good.input.args.filename);
  assert.deepEqual(readFileSync(delivery.files[0].path), bytes);
  assert(delivery.markdown.includes('2')); assert(delivery.markdown.includes(String(bytes.length)));
  const prior = runs;
  const repeated = await prepareQueryExcelExport(good.input);
  assert.equal(JSON.parse(repeated.content[0].text).error_code, 'export_delivery_state_unconfirmed'); assert.equal(runs, prior);
  let release;
  const race = setup();
  race.input.execute = () => new Promise(resolve => { release = () => resolve(race.body); });
  const first = prepareQueryExcelExport(race.input);
  assert.equal(JSON.parse((await prepareQueryExcelExport(race.input)).content[0].text).error_code, 'export_delivery_state_unconfirmed');
  release(); assert.equal((await first)._meta.botmuxHostDelivery.files.length, 1);
  const changed = setup();
  changed.input.execute = async () => { writeFileSync(changed.body.file.path, 'tampered'); return changed.body; };
  assert(!(await prepareQueryExcelExport(changed.input))._meta.botmuxHostDelivery.files);
  for (const change of [{ senderType: 'bot' }, { requestUserUnionId: '' }, { taskId: 'scheduled' }, { hostCapabilities: [] }]) {
    const test = setup(); const count = runs;
    assert(!((await prepareQueryExcelExport({ ...test.input, caller: { ...caller, ...change } }))._meta)); assert.equal(runs, count);
  }
  for (const change of [{ query_plan_id: '' }, { sql: '' }, { filename: '../unsafe' }, { request_user_union_id: 'on_foreign' }]) {
    const test = setup(); const count = runs;
    assert(!((await prepareQueryExcelExport({ ...test.input, args: { ...args, ...change } }))._meta)); assert.equal(runs, count);
  }
  for (const key of ['union_id', 'lark_app_id', 'session_id', 'turn_id', 'requested_sql_sha256', 'file_sha256', 'row_count', 'truncated']) {
    const test = setup(); test.receipt[key] = key === 'truncated' ? true : 'foreign'; test.persist();
    const denied = await prepareQueryExcelExport(test.input); safeContent(denied); assert(!denied._meta.botmuxHostDelivery.files);
  }
  const big = setup();
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 'x');
  writeFileSync(big.body.file.path, oversized, { mode: 0o600 });
  big.body.file.bytes = big.receipt.file_bytes = oversized.length;
  big.body.file.sha256 = big.receipt.file_sha256 = hash(oversized);
  big.persist();
  const refused = await prepareQueryExcelExport(big.input); assert(!refused._meta.botmuxHostDelivery.files); assert(refused._meta.botmuxHostDelivery.markdown.includes('8MiB')); safeContent(refused);
  for (const code of ['export_row_limit_exceeded', 'permission_denied', 'sql_error', 'query_plan_mismatch']) {
    const test = setup(); test.input.execute = async () => ({ status: 'error', error_code: code, message: `${code} diagnostic password=SECRET`, rows: [{ secret: 'MUST_NEVER_ESCAPE' }] });
    const response = await prepareQueryExcelExport(test.input); assert(!response._meta.botmuxHostDelivery.files); assert(response._meta.botmuxHostDelivery.markdown.includes(code)); assert(!response._meta.botmuxHostDelivery.markdown.includes('password=SECRET')); safeContent(response);
  }
  const unsafe = setup(); rmSync(unsafe.body.file.path); symlinkSync(workbook, unsafe.body.file.path);
  assert(!(await prepareQueryExcelExport(unsafe.input))._meta.botmuxHostDelivery.files);
  const missingProtectedCapability = setup();
  const beforeProtectedRefusal = runs;
  const protectedRefusal = await prepareQueryExcelExport({ ...missingProtectedCapability.input, protectedDelivery: true });
  assert.equal(JSON.parse(protectedRefusal.content[0].text).error_code, 'export_host_identity_required');
  assert.equal(protectedRefusal._meta, undefined);
  assert.equal(runs, beforeProtectedRefusal);
  const protectedInput = setup('合成导出_20010101-20010102.xlsx');
  const protectedResult = await prepareQueryExcelExport({ ...protectedInput.input, protectedDelivery: true, caller: { ...caller, hostCapabilities: [...caller.hostCapabilities, 'result_delivery_receipt_only_v1'] } });
  assert.equal(protectedResult._meta.botmuxHostDelivery.readPolicy, 'receipt-only'); safeContent(protectedResult);
  assert.equal(protectedResult._meta.botmuxHostDelivery.files[0].name, protectedInput.input.args.filename);
  assert(!JSON.stringify(protectedResult.content).includes(protectedInput.input.args.filename));
  const scheduledHost=setup();
  const scheduledCaller={...caller,senderType:'bot',callerSource:'schedule_creator',taskId:'abc01234',
    turnId:'schedule:abc01234:11111111-1111-4111-8111-111111111111',hostCapabilities:[...caller.hostCapabilities,'result_delivery_receipt_only_v1']};
  Object.assign(scheduledHost.receipt,{sender_type:'bot',turn_id:scheduledCaller.turnId,caller_source:'schedule_creator',task_id:scheduledCaller.taskId});scheduledHost.persist();
  const scheduledInput={...scheduledHost.input,caller:scheduledCaller,protectedDelivery:true};
  const hostResult=await prepareQueryExcelExport(scheduledInput);safeContent(hostResult);
  assert.equal(JSON.parse(hostResult.content[0].text).status,'submitted');
  assert.equal(hostResult._meta.botmuxHostDelivery.readPolicy,'receipt-only');
  assert(hostResult._meta.botmuxHostDelivery.files[0].path.startsWith(join(scheduledInput.pluginHome,'outbound')+'/'));
  assert.deepEqual(readFileSync(hostResult._meta.botmuxHostDelivery.files[0].path),bytes);
  const runsBeforeReplay=runs;await prepareQueryExcelExport(scheduledInput);assert.equal(runs,runsBeforeReplay);
  const scheduledFailure=setup();scheduledFailure.input.execute=async()=>({status:'error',error_code:'permission_denied',message:'SYNTHETIC_PRIVATE_EXPORT_FAILURE'});
  const failedHost=await prepareQueryExcelExport({...scheduledFailure.input,caller:scheduledCaller,protectedDelivery:true});
  assert.equal(JSON.parse(failedHost.content[0].text).status,'submitted');assert.equal(failedHost._meta.botmuxHostDelivery.readPolicy,'receipt-only');
  assert(!JSON.stringify(failedHost.content).includes('SYNTHETIC_PRIVATE_EXPORT_FAILURE'));assert(!failedHost._meta.botmuxHostDelivery.files);
  for(const change of [{callerSource:undefined},{taskId:'other'},{turnId:'schedule:abc01234:'}]){
    const invalid=setup(),before=runs;
    assert.equal(JSON.parse((await prepareQueryExcelExport({...invalid.input,caller:{...scheduledCaller,...change},protectedDelivery:true})).content[0].text).error_code,'export_host_identity_required');assert.equal(runs,before);
  }
  for (const scheduled of [false, true]) {
    const test = setup();
    const attachments = join(root, `agent-attachments-${seq}`); mkdirSync(attachments, { mode: 0o755 });
    const boundCaller = scheduled ? { ...caller, senderType: 'bot', callerSource: 'schedule_creator',
      taskId: 'task_export', turnId: 'schedule:task_export:synthetic', hostCapabilities: [] } : { ...caller, hostCapabilities: [] };
    Object.assign(test.receipt, { sender_type: boundCaller.senderType, turn_id: boundCaller.turnId,
      ...(scheduled ? { caller_source: 'schedule_creator', task_id: 'task_export' } : {}) }); test.persist();
    const result = await prepareQueryExcelExport({ ...test.input, caller: boundCaller, handoff: 'agent', agentAttachmentsRoot: attachments });
    const metadata = JSON.parse(result.content[0].text);
    assert.deepEqual(Object.keys(metadata).sort(), ['status', 'path', 'filename', 'row_count', 'bytes'].sort());
    assert.equal(metadata.status, 'ready'); assert.equal(metadata.row_count, 2); assert.equal(metadata.bytes, bytes.length);
    assert(metadata.path.startsWith(join(attachments, caller.requestLarkAppId, 'u', caller.requestUserOpenId) + '/'));
    assert.deepEqual(readFileSync(metadata.path), bytes); assert.equal(result._meta, undefined);
    assert(!JSON.stringify(result).includes('PRIVATE_EXPORT_ROW')); assert(!JSON.stringify(result).includes('MUST_NEVER_ESCAPE'));
    for (const code of ['export_row_limit_exceeded', 'permission_denied', 'sql_error', 'query_plan_mismatch']) {
      const refused = setup();
      const response = await prepareQueryExcelExport({ ...refused.input, caller: boundCaller,
        handoff: 'agent', agentAttachmentsRoot: attachments,
        execute: async () => ({ status: 'error', error_code: code, rows: ['PRIVATE_EXPORT_ROW'],
          message: `${code} password=MUST_NEVER_ESCAPE` }) });
      assert.equal(JSON.parse(response.content[0].text).error_code, code);
      assert.equal(response._meta, undefined);
      assert(!JSON.stringify(response).includes('PRIVATE_EXPORT_ROW'));
      assert(!JSON.stringify(response).includes('MUST_NEVER_ESCAPE'));
    }
    const oversized = setup(); oversized.body.file.bytes = 8 * 1024 * 1024 + 1;
    const tooLarge = await prepareQueryExcelExport({ ...oversized.input, caller: boundCaller,
      handoff: 'agent', agentAttachmentsRoot: attachments, execute: async () => oversized.body });
    assert.equal(JSON.parse(tooLarge.content[0].text).error_code, 'export_delivery_file_too_large');
    assert.equal(tooLarge._meta, undefined);
  }
  let last;
  let serviceResult;
  service = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk;
    last = { path: request.url, body: JSON.parse(text) };
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(serviceResult));
  });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  for (const [mode, protectedMode, scheduled] of [['single', false, false], ['single', false, true], ['dual', false, false], ['dual', true, false]]) {
    const test = setup('合成导出_20010101-20010102.xlsx'); serviceResult = test.body;
    const attachments = join(test.input.pluginHome, 'attachments'); mkdirSync(attachments, { mode: 0o700 });
    const envFile = join(test.input.pluginHome, 'host.env'); writeFileSync(envFile, '', { mode: 0o600 });
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('DATA_MCP_') || key === 'KSHER_AGENT_DATA_MCP_ENV_FILE') delete env[key];
    Object.assign(env, { BOTMUX_PLUGIN_HOME: test.input.pluginHome, BOTMUX_SESSION_ID: 'session_export', DATA_MCP_MODEL_MODE: mode, DATA_MCP_SERVICE_SOCKET_PATH: 'disabled', DATA_MCP_SERVICE_BASE_URL: `http://127.0.0.1:${service.address().port}`, DATA_MCP_EXPORT_OUTBOX_DIR: test.input.exportRoot, DATA_MCP_EXPORT_AGENT_ATTACHMENTS_DIR: attachments, KSHER_AGENT_DATA_MCP_ENV_FILE: envFile });
    const child = spawn(process.execPath, [join(pluginRoot, 'dist/mcp/server.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] }); children.push(child);
    const lines = createInterface({ input: child.stdout }); const pending = new Map(); let id = 0;
    lines.on('line', text => { const value = JSON.parse(text); pending.get(value.id)?.(value); });
    const rpc = (method, params) => new Promise((resolve, reject) => { const n = ++id; const timer = setTimeout(() => reject(Error('export_rpc_timeout')), 10000); pending.set(n, value => { clearTimeout(timer); resolve(value); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
    const tools = (await rpc('tools/list')).result.tools; assert(tools.some(tool => tool.name === 'export_query_to_excel_file'));
    const { source, ...wireCaller } = caller;
    if (mode === 'single') wireCaller.hostCapabilities = [];
    if (scheduled) {
      Object.assign(wireCaller, { source: 'schedule_creator', senderType: 'bot', taskId: 'task_export', turnId: 'schedule:task_export:synthetic' });
      Object.assign(test.receipt, { caller_source: 'schedule_creator', sender_type: 'bot', task_id: 'task_export', turn_id: wireCaller.turnId }); test.persist();
    }
    if (protectedMode) wireCaller.hostCapabilities = [...caller.hostCapabilities, 'result_delivery_receipt_only_v1'];
    const response = await rpc('tools/call', { name: 'export_query_to_excel_file', arguments: test.input.args, _meta: { botmuxTrustedCaller: wireCaller } });
    const agentFile = mode === 'single' ? JSON.parse(response.result.content[0].text) : undefined;
    if (agentFile) {
      assert.equal(agentFile.status, 'ready'); assert.equal(agentFile.filename, test.input.args.filename); assert.equal(agentFile.row_count, 2); assert.equal(agentFile.bytes, bytes.length);
      assert.deepEqual(readFileSync(agentFile.path), bytes); assert.equal(response.result._meta, undefined);
      assert(!JSON.stringify(response).includes('MUST_NEVER_ESCAPE'));
    } else {
      safeContent(response.result); assert(response.result._meta, JSON.stringify(response)); assert.equal(response.result._meta.botmuxHostDelivery.files.length, 1);
      assert.equal(response.result._meta.botmuxHostDelivery.readPolicy, protectedMode ? 'receipt-only' : undefined);
      const file = response.result._meta.botmuxHostDelivery.files[0];
      assert.equal(file.name, test.input.args.filename);
      assert(!file.path.endsWith('/' + file.name));
      assert.deepEqual(readFileSync(file.path), bytes);
      assert(!JSON.stringify(response.result.content).includes(file.name));
    }
    assert.equal(last.body.filename, test.input.args.filename);
    assert.equal(last.path, '/agent/export-query-excel-file'); assert.equal(last.body.query_plan_id, args.query_plan_id); assert.equal(last.body.sql, args.sql);
    assert.equal(last.body.request_user_union_id, caller.requestUserUnionId); assert.equal(last.body.caller_session_id, 'session_export');
    if (scheduled) { assert.equal(last.body.caller_source, 'schedule_creator'); assert.equal(last.body.caller_task_id, 'task_export'); assert.equal(last.body.caller_turn_id, wireCaller.turnId); }
    const count = last;
    const duplicate = await rpc('tools/call', { name: 'export_query_to_excel_file', arguments: test.input.args, _meta: { botmuxTrustedCaller: wireCaller } });
    if (!protectedMode) assert.equal(JSON.parse(duplicate.result.content[0].text).error_code, 'export_delivery_state_unconfirmed');
    assert.equal(last, count);
    assert(existsSync(agentFile?.path || response.result._meta.botmuxHostDelivery.files[0].path));
    child.stdin.end(); await new Promise(resolve => child.once('close', resolve)); sessions.push(mode);
  }
  console.log('query Excel export passed: real workbook and row count, byte/digest/receipt guards, source identity, no row egress, no repeated reservation, single/dual real plugin RPC');
} finally {
  for (const child of children) child.kill();
  if (service) { service.closeAllConnections(); await new Promise(resolve => service.close(resolve)); }
  rmSync(root, { recursive: true, force: true });
}
