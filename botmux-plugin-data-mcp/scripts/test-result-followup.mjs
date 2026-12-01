import {installFakeNativeCli} from './test-native-fixture.mjs';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isPrivateModelAddress,
  isProxyFakeIpAddress,
  parseResultModelTestException,
  pinnedModelLookup,
  resolvePrivateModelAddress,
} from '../src/mcp/private-network.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { installFakeBotmux } from './test-botmux-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const root = mkdtempSync(join(tmpdir(), 'data-mcp-followup-'));
const pluginHome = join(root, 'plugin-home');
const fakeBotmux = installFakeBotmux(root);
const botmuxLog = join(root, 'botmux.jsonl');
const rowSentinel = 'SYNTHETIC_ROW_SENTINEL_4821';
const modelSentinel = 'SYNTHETIC_MODEL_SENTINEL_7734';
const modelOutput = `${modelSentinel}:${rowSentinel}`;
const bindingSecret = '0123456789abcdef0123456789abcdef';
let planCounter = 0;
let modelCalls = 0;
let runQueryCalls = 0;
const modelPayloads = [];
let mutateActiveResultDuringModelCall;
let resolveOldConcurrentStarted;
let resolveOldFailureStarted;
const oldConcurrentStarted = new Promise(resolve => { resolveOldConcurrentStarted = resolve; });
const oldFailureStarted = new Promise(resolve => { resolveOldFailureStarted = resolve; });

function waitForFixtureSignal(signal, label) {
  return Promise.race([
    signal,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error(`timed out waiting for ${label}`)),
      5_000,
    )),
  ]);
}
function jsonResponse(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

const service = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (req.url === '/validate') {
      planCounter += 1;
      jsonResponse(res, {
        status: 'success', datasource: 'tchouse-c', normalized_sql: body.sql,
        tables: ['synthetic.events'], columns: ['synthetic_value'],
        query_plan_id: `synthetic-plan-${planCounter}`,
      });
      return;
    }
    if (req.url === '/run') {
      runQueryCalls += 1;
      if (body.query_plan_id === 'concurrent-old-failure') {
        resolveOldFailureStarted();
        setTimeout(() => jsonResponse(res, {
          status: 'error', result_class: 'policy_error', datasource: 'dlc',
          query_id: 'dlc-concurrent-old-failure', error_code: 'query_failed', retryable: false,
          failure_stage: 'dlc_authorization', failure_action: 'DescribeTasks',
          diagnostic_source: 'wedata-tencent-workflow', diagnostic_case: 'PERM-002',
          diagnostic_summary: '合成旧请求失败', suggested_action: '合成建议',
        }), 300);
        return;
      }
      const scenario = body.query_plan_id === 'concurrent-old'
        ? { marker: 'OLD_RESULT', delayMs: 300 }
        : body.query_plan_id === 'concurrent-new'
          ? { marker: 'NEW_RESULT', delayMs: 10 }
          : null;
      if (body.query_plan_id === 'concurrent-old') resolveOldConcurrentStarted();
      const columns = [
        { name: 'synthetic_value', type: 'String' },
        ...(scenario ? [{ name: 'scenario_marker', type: 'String' }] : []),
      ];
      const response = {
        status: 'success', datasource: 'tchouse-c', row_count: 1,
        rows_before_limit_at_least: 1, truncated: false,
        effective_limit: 200, truncation_uncertain: true,
        user_limit_reached: false,
        user_limit_notice: '当前结果仅代表限定范围，不能用于全量汇总。',
        limit_notice: '查询结果达到或超出限制（上限 200 行）',
        limit_injected: true, limit_capped: false,
        columns,
        rows: [{ synthetic_value: rowSentinel, ...(scenario ? { scenario_marker: scenario.marker } : {}) }],
        result_context: canonicalContext(columns),
      };
      if (scenario) setTimeout(() => jsonResponse(res, response), scenario.delayMs);
      else jsonResponse(res, response);
      return;
    }
    jsonResponse(res, { status: 'error' }, 404);
  });
});
await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
const serviceAddress = service.address();
if (!serviceAddress || typeof serviceAddress === 'string') throw new Error('service fixture did not bind');

const model = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(req.url==='/tokenize'){jsonResponse(res,{count:100,max_model_len:262144});return;}
    if (!JSON.stringify(body).includes(rowSentinel)) throw new Error('internal model did not receive stored synthetic row');
    if (JSON.stringify(body).includes('CAS_REPLACE_SYNTHETIC')) mutateActiveResultDuringModelCall?.();
    modelPayloads.push(body);
    modelCalls += 1;
    jsonResponse(res,{markdown:'# 合成结果\n\n'+(body.rows[0].scenario_marker||modelOutput)});
  });
});
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
const modelAddress = model.address();
if (!modelAddress || typeof modelAddress === 'string') throw new Error('model fixture did not bind');

const hostEnvFile = join(root, 'host.env');
writeFileSync(hostEnvFile, [
  `DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${modelAddress.port}/v1/chat/completions`,
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL=internal-test-model',
  `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${modelAddress.port}/tokenize`,
  `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${modelAddress.port}/model`)}`,
  `DATA_MCP_RESULT_BINDING_HMAC_KEY=${bindingSecret}`,
].join('\n') + '\n', { mode: 0o600 });

function spawnPlugin(sessionId, envFile = hostEnvFile, hook) {
  const entry=process.env.DATA_MCP_TEST_SERVER_ENTRY || join(pluginRoot, hook?'src':'dist', 'mcp', 'server.js');
  const child = spawn(process.execPath, [...(hook?['--import',hook]:[]),entry], {
    cwd: pluginRoot,
    env: fakeBotmux.env({
      BOTMUX_SESSION_ID: sessionId,
      BOTMUX_PLUGIN_HOME: pluginHome,
      DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
      DATA_MCP_VALIDATE_SQL_ENDPOINT: `http://127.0.0.1:${serviceAddress.port}/validate`,
      DATA_MCP_RUN_QUERY_ENDPOINT: `http://127.0.0.1:${serviceAddress.port}/run`,
      KSHER_AGENT_DATA_MCP_ENV_FILE: envFile,
      FAKE_BOTMUX_LOG: botmuxLog,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffered = '';
  let stderr = '';
  const pending = new Map();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffered += chunk;
    for (;;) {
      const newline = buffered.indexOf('\n');
      if (newline < 0) break;
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (!line) continue;
      const response = JSON.parse(line);
      const waiter = pending.get(response.id);
      if (waiter) {
        pending.delete(response.id);
        waiter.resolve(response);
      }
    }
  });
  let nextId = 1;
  return {
    child,
    call(name, arguments_, caller) {
      const id = nextId++;
      const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0', id, method: 'tools/call',
        params: { name, arguments: arguments_, _meta: { botmuxTrustedCaller: caller } },
      })}\n`);
      return promise;
    },
    list() {
      const id = nextId++;
      const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} })}\n`);
      return promise;
    },
    async close() {
      child.stdin.end();
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (code !== 0) throw new Error(`plugin exited ${code}: ${stderr}`);
    },
    stderr() { return stderr; },
  };
}

function toolPayload(response) {
  return JSON.parse(response?.result?.content?.[0]?.text || '{}');
}
function latestBotmuxContent() {
  return readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean)
    .map(JSON.parse).filter(row => row.args[0] === 'send').at(-1)?.content || '';
}

const callerA = {
  requestUserOpenId: 'ou_synthetic_a', requestUserUnionId: 'on_synthetic_a',
  requestLarkAppId: 'cli_synthetic', senderType: 'user', turnId: 'om_initial',
  hostCapabilities: ['result_delivery_v1'],
};
const plugin = spawnPlugin('session-synthetic-a');
const listed = (await plugin.list()).result?.tools ?? [];
if (!listed.some(tool => tool.name === 'continue_query_result_for_user')) throw new Error('follow-up tool missing');
if (listed.some(tool => ['frozen_query_raw', 'execute_frozen_query'].includes(tool.name))) {
  throw new Error('raw-result tool remained model-visible');
}
const retiredRawCall = await plugin.call('frozen_query_raw', { payload: { sql: 'SELECT synthetic_value' } }, callerA);
const retiredRawText = JSON.stringify(retiredRawCall);
if (!retiredRawText.includes('unknown_tool') || retiredRawText.includes(rowSentinel)) {
  throw new Error('raw-result invocation route remained callable');
}
const followupSchema = listed.find(tool => tool.name === 'continue_query_result_for_user')?.inputSchema;
const schemaText = JSON.stringify(followupSchema);
for (const forbidden of ['result_id', 'session_id', 'union_id', 'app_id', 'identity']) {
  if (schemaText.includes(forbidden)) throw new Error(`follow-up schema exposes ${forbidden}`);
}

const initial = await plugin.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', datasource: 'tchouse-c',
  query_plan_id: 'synthetic-initial-plan', output_mode: 'analysis', question: 'initial',
}, callerA);
const initialVisible = JSON.stringify(initial.result?.content ?? []);
if (initialVisible.includes(rowSentinel) || initialVisible.includes(modelSentinel)) throw new Error('initial result leaked');
if (toolPayload(initial).status !== 'delivered') {
  throw new Error('initial internal-model result was not directly delivered');
}

const followupCaller = { ...callerA, turnId: 'om_followup' };
const followup = await plugin.call('continue_query_result_for_user', {
  question: 'continue from the active synthetic result', output_mode: 'analysis',
  result_id: 'model-forged-result', requestUserUnionId: 'on_forged',
}, followupCaller);
const followupVisible = JSON.stringify(followup.result?.content ?? []);
if (followupVisible.includes(rowSentinel) || followupVisible.includes(modelSentinel)) throw new Error('follow-up result leaked');
if (toolPayload(followup).status !== 'delivered') {
  throw new Error('follow-up internal-model result was not directly delivered');
}
const callsAfterFollowup = modelCalls;
const queriesAfterFollowup = runQueryCalls;

const liveStore = new ResultStore({ pluginHome, secret: bindingSecret });
const liveIdentity = {
  unionId: callerA.requestUserUnionId,
  appId: callerA.requestLarkAppId,
  sessionId: 'session-synthetic-a',
};
const resultBeforeRejection = liveStore.read(liveIdentity);
for (const outputs of [['analysis'], ['analysis', 'chart']]) {
  const repeated = toolPayload(await plugin.call('continue_query_result_for_user', {
    question: 'repeat', requested_outputs: outputs,
  }, followupCaller));
  assert.equal(repeated.status, 'rate_limited');
  assert.equal(repeated.error_code, 'rate_limited');
  assert.equal(repeated.reason, 'followup_output_already_reserved');
  assert.equal(repeated.task_accepted, false);
  assert.equal(repeated.retry_after, undefined);
  assert.equal(modelCalls, callsAfterFollowup, 'rejected attempt must not start model processing');
  assert.equal(runQueryCalls, queriesAfterFollowup, 'rejected attempt must not re-query');
  assert.deepEqual(liveStore.read(liveIdentity), resultBeforeRejection, 'rejection must not update the cached result');
  assert(!JSON.stringify(repeated).includes(rowSentinel));
  assert(!JSON.stringify(repeated).includes(modelSentinel));
}
mutateActiveResultDuringModelCall = () => {
  const current = liveStore.read(liveIdentity);
  if (current.status !== 'active') throw new Error('CAS fixture could not find active result');
  liveStore.put(liveIdentity, current.record.payload);
};
const sendsBeforeStale = readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean)
  .map(JSON.parse).filter(row => row.args[0] === 'send').length;
const outbound = join(pluginHome, 'outbound');
const filesBeforeStale = readdirSync(outbound).sort();
const staleFollowup = await plugin.call('continue_query_result_for_user', {
  question: 'CAS_REPLACE_SYNTHETIC', requested_outputs: ['excel'],
}, { ...callerA, turnId: 'om_cas_replace' });
mutateActiveResultDuringModelCall = undefined;
if (!JSON.stringify(staleFollowup).includes('result_superseded')
  || staleFollowup.result?._meta?.botmuxHostDelivery
  || readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean)
    .map(JSON.parse).filter(row => row.args[0] === 'send').length !== sendsBeforeStale) {
  throw new Error('result replacement during follow-up did not fail closed');
}

assert.deepEqual(readdirSync(outbound).sort(), filesBeforeStale, 'superseded follow-up left uncommitted attachments');

// Preparation owns attachments until successful handoff, even when audit or
// persistence fails after writing. Faults target real components, not mock returns.
for(const scenario of ['cas','audit_success','audit_requested','audit_always','cas_audit_failed','touch_rename','touch_after_rename']){
 const session='followup-fault-'+scenario,identity={...liveIdentity,sessionId:session};
 const base=liveStore.put(identity,liveStore.read(liveIdentity).record.payload);
 const arm=join(root,scenario+'.armed'),trace=join(root,scenario+'.trace'),hook=join(root,scenario+'.hook.mjs');
 writeFileSync(hook,`
 import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
 import {ResultStore} from ${JSON.stringify(new URL('../src/mcp/result-store.js',import.meta.url).href)};
 const scenario=${JSON.stringify(scenario)},arm=${JSON.stringify(arm)},trace=${JSON.stringify(trace)};
 const record=x=>fs.appendFileSync(trace,JSON.stringify(x)+'\\n'),armed=()=>fs.existsSync(arm);
 const audit=ResultStore.prototype.audit;
 ResultStore.prototype.audit=function(...args){const phase=args[4];if(armed()&&((scenario==='audit_success'&&phase==='result_agent_succeeded')||(scenario==='audit_requested'&&phase==='delivery_requested')||scenario==='audit_always'||(scenario==='cas_audit_failed'&&phase==='result_superseded'))){record({fault:'audit',phase});throw Error('SYNTHETIC_INTERNAL_AUDIT');}return audit.apply(this,args);};
 const rename=fs.renameSync;fs.renameSync=function(a,b){if(armed()&&scenario.startsWith('touch_')&&String(b).includes('/records/')){record({fault:'rename',writtenBytes:fs.statSync(a).size});if(scenario==='touch_after_rename')rename(a,b);throw Error('SYNTHETIC_INTERNAL_WRITE');}return rename(a,b);};syncBuiltinESMExports();
 `);
 const beforeFiles=readdirSync(outbound).sort(),beforeSends=readFileSync(botmuxLog,'utf8'),beforeRuns=runQueryCalls;
 mutateActiveResultDuringModelCall=()=>{if(scenario==='cas'||scenario==='cas_audit_failed')liveStore.put(identity,base.payload);writeFileSync(arm,'armed');};
 const faultPlugin=spawnPlugin(session,hostEnvFile,hook);
 try{
  const response=await faultPlugin.call('continue_query_result_for_user',{question:'CAS_REPLACE_SYNTHETIC',requested_outputs:['excel']},{...callerA,turnId:'om_'+scenario});
  assert.equal(toolPayload(response).error_code,['cas','cas_audit_failed'].includes(scenario)?'result_superseded':'delivery_failed');
  assert.deepEqual(readdirSync(outbound).sort(),beforeFiles,scenario+': unsubmitted attachment leaked');
  assert.equal(readFileSync(botmuxLog,'utf8'),beforeSends,scenario+': must not send');assert.equal(runQueryCalls,beforeRuns,scenario+': must not requery');
  assert(!JSON.stringify(response).includes('SYNTHETIC_INTERNAL_'));assert(!JSON.stringify(response).includes(rowSentinel));
  const reopened=new ResultStore({pluginHome,secret:bindingSecret}).read(identity);assert.equal(reopened.status,'active');assert.deepEqual(reopened.record.payload,base.payload);
  const events=existsSync(trace)?readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse):[];
  if(scenario!=='cas')assert(events.length>0,'injection must actually fire');if(scenario==='audit_always')assert.equal(events.length,2);
  if(scenario.startsWith('touch_'))assert(events[0].writtenBytes>0,'failure must follow a real partial write');
 }finally{mutateActiveResultDuringModelCall=undefined;await faultPlugin.close();}
}

const callerB = { ...callerA, requestUserUnionId: 'on_synthetic_b', turnId: 'om_user_b' };
const crossUser = await plugin.call('continue_query_result_for_user', { question: 'cross user' }, callerB);
if (!JSON.stringify(crossUser).includes('no_active_result')) throw new Error('cross-user binding failed');
const crossApp = await plugin.call('continue_query_result_for_user', { question: 'cross app' }, {
  ...callerA, requestLarkAppId: 'cli_other', turnId: 'om_app',
});
if (!JSON.stringify(crossApp).includes('no_active_result')) throw new Error('cross-app binding failed');
const botCaller = await plugin.call('continue_query_result_for_user', { question: 'bot caller' }, {
  ...callerA, senderType: 'bot', turnId: 'om_bot',
});
if (!JSON.stringify(botCaller).includes('trusted_human_or_schedule_required')) throw new Error('bot follow-up was not rejected');

const excel = await plugin.call('continue_query_result_for_user', {
  question: 'export the active result', requested_outputs: ['excel'],
}, followupCaller);
const excelVisible = JSON.stringify(excel.result?.content ?? []);
if (excelVisible.includes(rowSentinel) || excelVisible.includes('.xlsx') || excelVisible.includes(root)) {
  throw new Error('Excel direct-delivery receipt exposed rows or attachment paths');
}
if (toolPayload(excel).status !== 'delivered' || toolPayload(excel).attachmentCount !== 1) {
  throw new Error('Excel follow-up did not use the Agent tool and trusted delivery');
}
const excelSend = readFileSync(botmuxLog, 'utf8').trim().split('\n').map(JSON.parse)
  .filter(row => row.args[0] === 'send' && row.args.includes('--files')).at(-1);
if (excelSend.args[excelSend.args.indexOf('--response-kind') + 1] !== 'auxiliary') {
  throw new Error('same-turn missing output must use auxiliary after the primary final');
}

const auditText = readFileSync(join(pluginHome, 'active-results-v1', 'audit.jsonl'), 'utf8');
if (auditText.includes(rowSentinel) || auditText.includes(modelSentinel)
  || auditText.includes('continue from the active synthetic result')) {
  throw new Error('audit log contains result data, internal-model output, or raw question text');
}
if (plugin.stderr().includes(rowSentinel) || plugin.stderr().includes(modelSentinel)) {
  throw new Error('plugin stderr contains result data or internal-model output');
}
if (modelPayloads.length < 2) throw new Error('internal model was not called for initial and follow-up analysis');
const manifest=modelPayloads[1].result_manifest;
for(const [key,value]of Object.entries({rows_before_limit_at_least:1,effective_limit:200,truncation_uncertain:true,user_limit_reached:false,user_limit_notice:'当前结果仅代表限定范围，不能用于全量汇总。',limit_notice:'查询结果达到或超出限制（上限 200 行）',limit_injected:true,limit_capped:false})){
 if(manifest[key]!==value)throw new Error('stored native follow-up lost limit evidence: '+key);
}

const sendsBeforeConcurrent = readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean)
  .map(JSON.parse).filter(row => row.args[0] === 'send').length;
const oldRequest = plugin.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', datasource: 'tchouse-c',
  query_plan_id: 'concurrent-old', output_mode: 'analysis', question: 'old concurrent result',
}, { ...callerA, turnId: 'om_concurrent_old' });
await waitForFixtureSignal(oldConcurrentStarted, 'old concurrent service request');
const newRequest = plugin.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', datasource: 'tchouse-c',
  query_plan_id: 'concurrent-new', output_mode: 'analysis', question: 'new concurrent result',
}, { ...callerA, turnId: 'om_concurrent_new' });
const [oldConcurrent, newConcurrent] = await Promise.all([oldRequest, newRequest]);
if (!JSON.stringify(oldConcurrent).includes('result_superseded')
  || toolPayload(newConcurrent).status !== 'delivered') {
  throw new Error('a slower first-turn result was not superseded by the newer generation');
}
const concurrentSends = readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean)
  .map(JSON.parse).filter(row => row.args[0] === 'send').slice(sendsBeforeConcurrent);
if (concurrentSends.length !== 1
  || !concurrentSends[0].content.includes('NEW_RESULT')
  || concurrentSends[0].content.includes('OLD_RESULT')) {
  throw new Error('superseded first-turn data was delivered or the newer result was not delivered once');
}
const concurrentActive = liveStore.read(liveIdentity);
if (concurrentActive.status !== 'active'
  || concurrentActive.record.payload.result.rows[0].scenario_marker !== 'NEW_RESULT') {
  throw new Error('the active result store retained the slower superseded generation');
}

const sendsBeforeFailureRace = readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean)
  .map(JSON.parse).filter(row => row.args[0] === 'send').length;
const oldFailureRequest = plugin.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', datasource: 'tchouse-c',
  query_plan_id: 'concurrent-old-failure', output_mode: 'analysis', question: 'old failure',
}, { ...callerA, turnId: 'om_concurrent_old_failure' });
await waitForFixtureSignal(oldFailureStarted, 'old failure service request');
const newerSuccessRequest = plugin.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', datasource: 'tchouse-c',
  query_plan_id: 'concurrent-new', output_mode: 'analysis', question: 'new success after old failure',
}, { ...callerA, turnId: 'om_concurrent_new_after_failure' });
const [oldFailure, newerSuccess] = await Promise.all([oldFailureRequest, newerSuccessRequest]);
if (!JSON.stringify(oldFailure).includes('result_superseded')
  || toolPayload(newerSuccess).status !== 'delivered') {
  throw new Error(`an older failed query was not superseded by the newer successful generation: ${JSON.stringify({
    oldFailure: toolPayload(oldFailure),
    newerSuccess: toolPayload(newerSuccess),
  })}`);
}
const failureRaceSends = readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean)
  .map(JSON.parse).filter(row => row.args[0] === 'send').slice(sendsBeforeFailureRace);
if (failureRaceSends.length !== 1
  || !failureRaceSends[0].content.includes('NEW_RESULT')
  || failureRaceSends[0].content.includes('DLC 查询失败')) {
  throw new Error('a superseded failure message was delivered after the newer result');
}

await plugin.close();

const lowQuotaFile = join(root, 'low-quota.env');
writeFileSync(lowQuotaFile, [
  `DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${modelAddress.port}/v1/chat/completions`,
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL=internal-test-model',
  `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${modelAddress.port}/tokenize`,
  `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${modelAddress.port}/model`)}`,
  `DATA_MCP_RESULT_BINDING_HMAC_KEY=${bindingSecret}`,
  'DATA_MCP_RESULT_MAX_BYTES=256',
].join('\n') + '\n', { mode: 0o600 });
const lowQuota = spawnPlugin('session-synthetic-a', lowQuotaFile);
const modelCallsBeforeLowQuota = modelCalls;
const queriesBeforeLowQuota = runQueryCalls;
const lowQuotaInitial = await lowQuota.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', datasource: 'tchouse-c',
  query_plan_id: 'synthetic-low-quota-plan', output_mode: 'analysis', question: 'low quota first turn',
}, { ...callerA, turnId: 'om_low_quota_initial' });
if (toolPayload(lowQuotaInitial).status !== 'result_binding_unavailable'
  || modelCalls !== modelCallsBeforeLowQuota || runQueryCalls !== queriesBeforeLowQuota) {
  throw new Error('result-store quota failure must stop before querying or invoking the result model');
}
const callsAfterLowQuotaInitial = modelCalls;
const lowQuotaFollowup = await lowQuota.call('continue_query_result_for_user', {
  question: 'must not use the previous active result',
}, { ...callerA, turnId: 'om_low_quota_followup' });
if (!JSON.stringify(lowQuotaFollowup).includes('no_active_result')
  || modelCalls !== callsAfterLowQuotaInitial) {
  throw new Error('result-store quota failure left a stale active result');
}
await lowQuota.close();

const otherSession = spawnPlugin('session-synthetic-other');
const crossSession = await otherSession.call('continue_query_result_for_user', { question: 'cross session' }, {
  ...callerA, turnId: 'om_other_session',
});
if (!JSON.stringify(crossSession).includes('no_active_result')) throw new Error('cross-session binding failed');
await otherSession.close();

const missingKeyFile = join(root, 'missing-key.env');
writeFileSync(missingKeyFile, [
  `DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${modelAddress.port}/v1/chat/completions`,
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL=internal-test-model',
  `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${modelAddress.port}/tokenize`,
  `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${modelAddress.port}/model`)}`,
].join('\n') + '\n', { mode: 0o600 });
const missingKey = spawnPlugin('session-missing-key', missingKeyFile);
const callsBeforeMissingKey = { query: runQueryCalls, model: modelCalls };
const missingKeyInitial = await missingKey.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', datasource: 'tchouse-c',
  query_plan_id: 'synthetic-missing-key-plan', output_mode: 'analysis', question: 'missing key first turn',
}, { ...callerA, turnId: 'om_missing_key_initial' });
if (toolPayload(missingKeyInitial).status !== 'result_binding_unavailable'
  || runQueryCalls !== callsBeforeMissingKey.query || modelCalls !== callsBeforeMissingKey.model) {
  throw new Error('missing result-store HMAC key must prevent unbound query/model calls');
}
const missingKeyResponse = await missingKey.call('continue_query_result_for_user', { question: 'missing key' }, {
  ...callerA, turnId: 'om_missing_key',
});
if (!JSON.stringify(missingKeyResponse).includes('identity_rejected')) throw new Error('missing HMAC key did not fail closed');
await missingKey.close();

const storeHome = join(root, 'store-unit');
const store = new ResultStore({
  pluginHome: storeHome,
  secret: bindingSecret,
  config: { idleTtlMs: 10, absoluteTtlMs: 100, maxResultBytes: 4096, maxOwnerBytes: 8192, maxTotalBytes: 16384 },
});
const identity = { unionId: 'on_unit', appId: 'cli_unit', sessionId: 'session_unit' };
const first = store.put(identity, { result: { rows: [{ value: rowSentinel }] } }, 100);
const mode = statSync(store.recordPath(first.bindingKey)).mode & 0o777;
if (mode !== 0o600) throw new Error(`result file mode was ${mode.toString(8)}`);
if (!store.reserveTurn(identity, 'turn-unit', 100) || store.reserveTurn(identity, 'turn-unit', 100)) {
  throw new Error('turn reservation was not one-shot');
}
const replacement = store.put(identity, { result: { rows: [] } }, 101);
if (replacement.createdAt !== 101 || replacement.absoluteExpiresAt !== 201) {
  throw new Error('new query result inherited the previous absolute TTL');
}
let casFailed = false;
try { store.assertVersion(identity, first.version, 101); } catch { casFailed = true; }
if (!casFailed) throw new Error('stale result version did not fail closed');
if (store.read(identity, 112).status !== 'expired') throw new Error('idle expiry failed');
if (store.put(identity, { result: { rows: [] } }, 113).version !== 1) {
  throw new Error('expired result was not replaced as a fresh active result');
}

// RFC1918 fixtures are built from synthetic octets; these are not deployment addresses.
for (const address of ['127.0.0.1', [10, 1, 2, 3].join('.'), [172, 16, 0, 1].join('.'), [172, 31, 255, 254].join('.'), [192, 168, 1, 1].join('.'), '::1', 'fd00::1']) {
  if (!isPrivateModelAddress(address)) throw new Error(`private model address was rejected: ${address}`);
}
for (const address of ['198.18.0.1', '8.8.8.8', '172.15.0.1', '172.32.0.1', '::ffff:8.8.8.8', '2001:4860:4860::8888']) {
  if (isPrivateModelAddress(address)) throw new Error(`non-private model address was accepted: ${address}`);
}
for (const address of ['198.18.0.1', '198.19.255.254']) {
  if (!isProxyFakeIpAddress(address)) throw new Error(`proxy fake IP was not recognized: ${address}`);
}
const privateResolution = await resolvePrivateModelAddress('synthetic.internal', async () => [
  { address: [10, 2, 3, 4].join('.'), family: 4 },
  { address: 'fd00::2', family: 6 },
]);
if (privateResolution.address !== [10, 2, 3, 4].join('.')) throw new Error('private DNS resolution did not return a pinned address');
const pinnedLookup = pinnedModelLookup([10, 2, 3, 4].join('.'), 4);
const allLookupResult = await new Promise((resolve, reject) => {
  pinnedLookup('synthetic.internal', { all: true }, (error, addresses) => {
    if (error) reject(error);
    else resolve(addresses);
  });
});
if (!Array.isArray(allLookupResult)
  || allLookupResult.length !== 1
  || allLookupResult[0].address !== [10, 2, 3, 4].join('.')
  || allLookupResult[0].family !== 4) {
  throw new Error('pinned model lookup did not honor the Node all=true callback contract');
}
const singleLookupResult = await new Promise((resolve, reject) => {
  pinnedLookup('synthetic.internal', {}, (error, address, family) => {
    if (error) reject(error);
    else resolve({ address, family });
  });
});
if (singleLookupResult.address !== [10, 2, 3, 4].join('.') || singleLookupResult.family !== 4) {
  throw new Error('pinned model lookup did not honor the single-address callback contract');
}
const pinnedHttpServer = createServer((_req, res) => jsonResponse(res, { ok: true }));
await new Promise(resolve => pinnedHttpServer.listen(0, '127.0.0.1', resolve));
try {
  const address = pinnedHttpServer.address();
  if (!address || typeof address === 'string') throw new Error('pinned HTTP test server did not bind');
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: 'synthetic.internal',
      port: address.port,
      path: '/',
      lookup: pinnedModelLookup('127.0.0.1', 4),
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('error', reject);
    req.end();
  });
  if (response.statusCode !== 200 || JSON.parse(response.body).ok !== true) {
    throw new Error('pinned model lookup failed in a real HTTP request');
  }
} finally {
  await new Promise((resolve, reject) => pinnedHttpServer.close(error => error ? reject(error) : resolve()));
}
for (const answers of [
  [{ address: '198.18.0.1', family: 4 }],
  [{ address: [10, 2, 3, 4].join('.'), family: 4 }, { address: '8.8.8.8', family: 4 }],
  [],
]) {
  let rejected = false;
  try { await resolvePrivateModelAddress('synthetic.internal', async () => answers); }
  catch { rejected = true; }
  if (!rejected) throw new Error(`unsafe DNS answers were accepted: ${JSON.stringify(answers)}`);
}

const exceptionHost = 'synthetic-external.example';
const exceptionAddress = '203.0.113.10';
const exceptionValue = `host=${exceptionHost};ip=${exceptionAddress};expires=2099-12-31`;
let exceptionAuditCalls = 0;
const exceptionResolution = await resolvePrivateModelAddress(exceptionHost, async () => [
  { address: exceptionAddress, family: 4 },
], {
  testException: exceptionValue,
  now: Date.UTC(2099, 10, 30),
  onTestExceptionUsed: async (hostname) => {
    exceptionAuditCalls += 1;
    store.auditModelEndpointException(hostname, Date.UTC(2099, 10, 30));
  },
});
if (!exceptionResolution.testExceptionUsed || exceptionResolution.address !== exceptionAddress
  || exceptionAuditCalls !== 1) {
  throw new Error('exact test endpoint exception was not used and audited');
}
const exceptionAuditText = readFileSync(join(storeHome, 'active-results-v1', 'audit.jsonl'), 'utf8');
if (!exceptionAuditText.includes('model_endpoint_exception_used')
  || exceptionAuditText.includes(exceptionHost)
  || exceptionAuditText.includes(exceptionAddress)
  || exceptionAuditText.includes(rowSentinel)
  || exceptionAuditText.includes(modelSentinel)) {
  throw new Error('test endpoint exception audit leaked host, IP, or result data');
}

for (const scenario of [
  {
    label: 'hostname mismatch',
    hostname: 'other.example',
    answers: [{ address: exceptionAddress, family: 4 }],
    exception: exceptionValue,
    now: Date.UTC(2099, 10, 30),
  },
  {
    label: 'IP mismatch',
    hostname: exceptionHost,
    answers: [{ address: '203.0.113.11', family: 4 }],
    exception: exceptionValue,
    now: Date.UTC(2099, 10, 30),
  },
  {
    label: 'multiple DNS answers',
    hostname: exceptionHost,
    answers: [
      { address: exceptionAddress, family: 4 },
      { address: '203.0.113.11', family: 4 },
    ],
    exception: exceptionValue,
    now: Date.UTC(2099, 10, 30),
  },
  {
    label: 'expired exception',
    hostname: exceptionHost,
    answers: [{ address: exceptionAddress, family: 4 }],
    exception: `host=${exceptionHost};ip=${exceptionAddress};expires=2026-10-18`,
    now: Date.UTC(2026, 9, 19),
  },
  {
    label: 'missing exception',
    hostname: exceptionHost,
    answers: [{ address: exceptionAddress, family: 4 }],
    exception: undefined,
    now: Date.UTC(2099, 10, 30),
  },
]) {
  let exceptionUsed = false;
  let rejection;
  try {
    await resolvePrivateModelAddress(scenario.hostname, async () => scenario.answers, {
      testException: scenario.exception,
      now: scenario.now,
      onTestExceptionUsed: () => { exceptionUsed = true; },
    });
  } catch (error) { rejection = error; }
  if (exceptionUsed || rejection?.message !== 'result_model_network_not_private') {
    throw new Error(`${scenario.label} test endpoint exception was accepted or rejected incorrectly`);
  }
}

for (const invalid of [
  'host=*.example;ip=203.0.113.10;expires=2099-12-31',
  'host=synthetic.example;ip=203.0.113.0/24;expires=2099-12-31',
  'host=synthetic.example;ip=198.18.0.1;expires=2099-12-31',
  'host=synthetic.example;ip=127.0.0.1;expires=2099-12-31',
  `host=synthetic.example;ip=${[10, 0, 0, 1].join('.')};expires=2099-12-31`,
  'host=203.0.113.10;ip=203.0.113.10;expires=2099-12-31',
  'host=one.example;ip=203.0.113.10;expires=2099-12-31;host=two.example',
]) {
  if (parseResultModelTestException(invalid, Date.UTC(2099, 10, 30))) {
    throw new Error(`invalid test endpoint exception was accepted: ${invalid}`);
  }
}
if (parseResultModelTestException(
  'host=synthetic.example;ip=203.0.113.10;expires=2099-12-31',
  Date.UTC(2099, 0, 1),
)) {
  throw new Error('test endpoint exception longer than 60 days was accepted');
}

// Exercise the actual runtime network boundary; harmless formatting changes
// must not invalidate the private-network and pinned-DNS behavior checks.
const httpModule = (await import('node:http')).default;
const dnsModule = (await import('node:dns/promises')).default;
const {syncBuiltinESMExports} = await import('node:module');
const {runInternalResultAgent} = await import('../src/result-agent/runtime.js');
const realRequest=httpModule.request, realLookup=dnsModule.lookup;
const runtimeHost='synthetic-runtime.example'; let runtimeRequests=0, exceptionEvents=0;
const runtimeConfig={DATA_MCP_RESULT_MODEL_ENDPOINT:`http://${runtimeHost}/v1/chat/completions`,DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:runtimeHost,DATA_MCP_RESULT_MODEL:'synthetic-runtime-network',DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:`http://${runtimeHost}/tokenize`,DATA_MCP_RESULT_CLI_BIN:installFakeNativeCli(root,`http://127.0.0.1:${modelAddress.port}/model`)};
const runtimeColumns=[{name:'synthetic_value',type:'String'}];
const runtimeOptions={taskId:'12121212-1212-4212-8212-121212121212',result:{status:'success',datasource:'tchouse-c',rows:[{synthetic_value:rowSentinel}],row_count:1,columns:runtimeColumns,result_context:canonicalContext(runtimeColumns)},question:'Synthetic network boundary test',requestedOutputs:['analysis'],pluginHome:root,runtimeConfig:{value:key=>runtimeConfig[key]},onTestExceptionUsed:()=>{exceptionEvents++;}};
try {
  dnsModule.lookup=async(host,...args)=>host===runtimeHost?[{address:'203.0.113.10',family:4}]:realLookup(host,...args);
  httpModule.request=function(url,options,callback){
    if(url.hostname!==runtimeHost)return realRequest.call(this,url,options,callback);
    options.lookup(runtimeHost,{},(error,address,family)=>{if(error||address!=='203.0.113.10'||family!==4)throw new Error('runtime request did not pin validated DNS');});
    runtimeRequests++;
    // A local responder replaces the wire target; no public network request.
    return realRequest.call(this,new URL(`http://127.0.0.1:${modelAddress.port}${url.pathname}`),options,callback);
  };
  syncBuiltinESMExports();
  let blocked;try{await runInternalResultAgent(runtimeOptions);}catch(error){blocked=error;}
  if(blocked?.message!=='result_model_network_not_private'||runtimeRequests!==0)throw new Error('runtime accepted unapproved public model host');
  const expiry=new Date(Date.now()+24*60*60*1000).toISOString().slice(0,10);
  runtimeConfig.DATA_MCP_RESULT_MODEL_TEST_EXCEPTION=`host=${runtimeHost};ip=203.0.113.10;expires=${expiry}`;
  const accepted=await runInternalResultAgent(runtimeOptions);
  if(accepted.audit.status!=='succeeded'||runtimeRequests!==1||exceptionEvents!==1)throw new Error('runtime test exception was not applied and audited');
} finally {httpModule.request=realRequest;dnsModule.lookup=realLookup;syncBuiltinESMExports();}

const warningEnvFile = join(root, 'test-exception-warning.env');
writeFileSync(warningEnvFile, [
  `DATA_MCP_RESULT_MODEL_TEST_EXCEPTION=${exceptionValue}`,
  `DATA_MCP_RESULT_BINDING_HMAC_KEY=${bindingSecret}`,
].join('\n') + '\n', { mode: 0o600 });
const warningPlugin = spawnPlugin('session-test-exception-warning', warningEnvFile);
await warningPlugin.list();
await warningPlugin.close();
if (!warningPlugin.stderr().includes('WARN test-only result model endpoint exception is configured')
  || warningPlugin.stderr().includes(exceptionHost)
  || warningPlugin.stderr().includes(exceptionAddress)) {
  throw new Error('test endpoint exception startup warning was missing or exposed endpoint details');
}

const publicEndpointFile = join(root, 'public-endpoint.env');
writeFileSync(publicEndpointFile, [
  'DATA_MCP_RESULT_MODEL_ENDPOINT=http://198.18.0.1/v1/chat/completions',
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=198.18.0.1',
  'DATA_MCP_RESULT_MODEL=internal-test-model',
  'DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://198.18.0.1/tokenize',
  `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${modelAddress.port}/model`)}`,
  `DATA_MCP_RESULT_BINDING_HMAC_KEY=${bindingSecret}`,
].join('\n') + '\n', { mode: 0o600 });
const publicEndpoint = spawnPlugin('session-public-endpoint', publicEndpointFile);
const publicDenied = await publicEndpoint.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', query_plan_id: 'synthetic-public-plan',
  output_mode: 'analysis', question: 'network guard',
}, { ...callerA, turnId: 'om_public_endpoint' });
if (toolPayload(publicDenied).status !== 'delivered') {
  throw new Error('non-private model endpoint failure was not directly delivered');
}
await publicEndpoint.close();
const publicFailureCard = latestBotmuxContent();
if (!publicFailureCard.includes('result_model_network_not_private')
  || publicFailureCard.includes(rowSentinel)
  || /^\s*\|/m.test(publicFailureCard)) {
  throw new Error('non-private model endpoint failure exposed raw rows or lost diagnosis');
}

let redirectHits = 0;
const redirect = createServer((_req, res) => {
  redirectHits += 1;
  res.writeHead(302, { location: `http://127.0.0.1:${modelAddress.port}/v1/chat/completions` });
  res.end();
});
await new Promise(resolve => redirect.listen(0, '127.0.0.1', resolve));
const redirectAddress = redirect.address();
if (!redirectAddress || typeof redirectAddress === 'string') throw new Error('redirect fixture did not bind');
const redirectEndpointFile = join(root, 'redirect-endpoint.env');
writeFileSync(redirectEndpointFile, [
  `DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${redirectAddress.port}/redirect`,
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL=internal-test-model',
  `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${redirectAddress.port}/tokenize`,
  `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${modelAddress.port}/model`)}`,
  `DATA_MCP_RESULT_BINDING_HMAC_KEY=${bindingSecret}`,
].join('\n') + '\n', { mode: 0o600 });
const redirected = spawnPlugin('session-redirect-endpoint', redirectEndpointFile);
const modelCallsBeforeRedirect = modelCalls;
const redirectDenied = await redirected.call('deliver_query_result_for_user', {
  sql: 'SELECT synthetic_value FROM synthetic.events', query_plan_id: 'synthetic-redirect-plan',
  output_mode: 'analysis', question: 'redirect guard',
}, { ...callerA, turnId: 'om_redirect_endpoint' });
if (toolPayload(redirectDenied).status !== 'delivered'
  || redirectHits !== 1 || modelCalls !== modelCallsBeforeRedirect) {
  throw new Error('internal model redirect was followed or not rejected');
}
await redirected.close();
const redirectFailureCard = latestBotmuxContent();
if (!redirectFailureCard.includes('result_agent_http_302')
  || redirectFailureCard.includes(rowSentinel)
  || /^\s*\|/m.test(redirectFailureCard)) {
  throw new Error('model redirect failure exposed raw rows or lost diagnosis');
}
redirect.close();

service.close();
model.close();
process.stdout.write('active result follow-up validation passed\n');
