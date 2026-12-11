import {installFakeNativeCli} from './test-native-fixture.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeBotmux } from './test-botmux-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const root = mkdtempSync(join(tmpdir(), 'data-mcp-delivery-'));
const pluginHome = join(root, 'plugin-home');
const hostEnvFile = join(root, 'host.env');
const missingConfigEnvFile = join(root, 'host-missing-config.env');
const botmuxLog = join(root, 'botmux.jsonl');
const sentinel = 'CONFIDENTIAL_BUSINESS_ROW_7319';
const modelOutput = '受控分析结果：合成记录。';
let modelSawSentinel = false;
let modelSawAuth = false;
let modelSawLimitEvidence = false;
let queryCount = 0;
let modelFailuresRemaining = 0;
let nativeTurnFailuresRemaining = 0;
let ungroundedResponsesRemaining = 0;

const runResult = {
  status: 'success', query_id: 'q_internal', row_count: 2,
  rows_before_limit_at_least: 2, truncated: false,
  effective_limit: 200, truncation_uncertain: true,
  user_limit_reached: false,
  user_limit_notice: '当前结果仅代表限定范围，不能用于全量汇总。',
  limit_notice: '查询结果达到或超出限制（上限 200 行）',
  limit_injected: true, limit_capped: false,
  columns: [{ name: 'stat_date' }, { name: 'amount' }, { name: 'secret' }],
  rows: [
    { stat_date: '2026-03-01', amount: 10, secret: sentinel },
    { stat_date: '2026-03-02', amount: 20, secret: sentinel },
  ],
  result_context: canonicalContext([
    { name: 'stat_date', type: 'Date' }, { name: 'amount', type: 'UInt64' }, { name: 'secret', type: 'String' },
  ]),
};

const dlcFailureResult = {
  status: 'error', result_class: 'policy_error', datasource: 'dlc',
  query_id: 'dlc-task-safe-1', error_code: 'query_failed', retryable: false,
  failure_stage: 'dlc_authorization', failure_action: 'DescribeTasks',
  diagnostic_source: 'wedata-tencent-workflow',
  diagnostic_case: 'PERM-002',
  diagnostic_summary: '运行身份缺少目标库 CREATE 权限，后续 SQL 尚未执行',
  suggested_action: '由有权限账号预建目标表并移除日常 DDL，或按审批流程补充目标库 CREATE 权限',
  upstream_secret: 'RAW_DLC_ERROR_MUST_NOT_LEAK',
};

const serviceServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    queryCount += 1;
    let requestBody = {};
    try { requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* fixture */ }
    const classifiedFailures = {
      qplan_sql_diagnostic: {error_code:'ck_47',result_class:'ck_query_error',quality_warnings:['Unknown identifier PRIVATE_FIELD in db.orders']},
      qplan_permission_diagnostic: {error_code:'permission_denied',issues:[{message:'SELECT denied on private_db.orders'}]},
      qplan_timeout_diagnostic: {error_code:'query_timeout',message:'PRIVATE_TIMEOUT_DETAIL'},
    };
    if(classifiedFailures[requestBody.query_plan_id]) {
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({status:'error',...classifiedFailures[requestBody.query_plan_id]}));return;
    }
    if (['qplan_throwif_true', 'qplan_divzero_true', 'qplan_transport_failure'].includes(requestBody.query_plan_id)) {
      res.writeHead(requestBody.query_plan_id === 'qplan_transport_failure' ? 503 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', message: 'PRIVATE_CONDITION_TRUE', error_code: 'query_failed' }));
      return;
    }
    const responseBody = requestBody.query_plan_id === 'qplan_dlc_failure'
      ? dlcFailureResult : runResult;
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req_delivery_fixture' });
    res.end(JSON.stringify(responseBody));
  });
});
await new Promise(resolve => serviceServer.listen(0, '127.0.0.1', resolve));
const serviceAddress = serviceServer.address();
if (!serviceAddress || typeof serviceAddress === 'string') throw new Error('service fixture did not bind');

const modelServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    if (modelFailuresRemaining > 0) {
      modelFailuresRemaining -= 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'synthetic provider failure' }));
      return;
    }
    const body = Buffer.concat(chunks).toString('utf8');
    if(req.url==='/tokenize'){modelSawAuth=req.headers.authorization==='Bearer internal-test-key';res.end(JSON.stringify({count:100,max_model_len:262144}));return;}
    if(nativeTurnFailuresRemaining>0){nativeTurnFailuresRemaining--;res.writeHead(503,{'content-type':'application/json'});res.end('{"error":"PRIVATE_NATIVE_FAILURE_DETAIL"}');return;}
    modelSawSentinel = body.includes(sentinel);
    const internalResult = JSON.parse(body);
    const manifest=internalResult.result_manifest || {};
    modelSawLimitEvidence = manifest.truncation_uncertain === true && manifest.user_limit_reached === false
      && manifest.user_limit_notice === '当前结果仅代表限定范围，不能用于全量汇总。'
      && manifest.limit_notice === '查询结果达到或超出限制（上限 200 行）';
    let markdown='# 合成结果\n\namount（合计）：30\n\n当前结果仅代表限定范围，不能用于全量汇总。';
    if(ungroundedResponsesRemaining>0){ungroundedResponsesRemaining--;markdown+='\n\n假设未来可能达到 999999，需进一步验证。';}
    if(internalResult.requested_outputs.includes('chart'))markdown+='\n```vega-lite\n'+JSON.stringify({data:{values:[{date:'2026-03-01',amount:10},{date:'2026-03-02',amount:20}]},mark:'line',encoding:{x:{field:'date',type:'nominal'},y:{field:'amount',type:'quantitative'}}})+'\n```';
    res.writeHead(200, {'content-type':'application/json'});res.end(JSON.stringify({markdown}));
  });
});
await new Promise(resolve => modelServer.listen(0, '127.0.0.1', resolve));
const modelAddress = modelServer.address();
if (!modelAddress || typeof modelAddress === 'string') throw new Error('model fixture did not bind');
writeFileSync(hostEnvFile, [
  `DATA_MCP_RESULT_MODEL_ENDPOINT=http://127.0.0.1:${modelAddress.port}/v1/chat/completions`,
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL=internal-test-model',
  `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT=http://127.0.0.1:${modelAddress.port}/tokenize`,
  `DATA_MCP_RESULT_CLI_BIN=${installFakeNativeCli(root,`http://127.0.0.1:${modelAddress.port}/controller`)}`,
  'DATA_MCP_RESULT_MODEL_API_KEY=internal-test-key',
  'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef',
].join('\n') + '\n', { mode: 0o600 });
writeFileSync(missingConfigEnvFile, [
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS=127.0.0.1',
  'DATA_MCP_RESULT_MODEL_API_KEY=internal-test-key',
  'DATA_MCP_RESULT_BINDING_HMAC_KEY=0123456789abcdef0123456789abcdef',
].join('\n') + '\n', { mode: 0o600 });

const fake = installFakeBotmux(root);
function runPlugin(requests, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [process.env.DATA_MCP_TEST_SERVER_ENTRY || join(pluginRoot, 'dist', 'mcp', 'server.js')], {
      cwd: pluginRoot,
      env: fake.env({
        BOTMUX_SESSION_ID: 'session_result_delivery_test',
        BOTMUX_PLUGIN_HOME: pluginHome,
        DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
        DATA_MCP_RUN_QUERY_ENDPOINT: `http://127.0.0.1:${serviceAddress.port}/agent/run-query`,
        KSHER_AGENT_DATA_MCP_ENV_FILE: hostEnvFile,
        FAKE_BOTMUX_LOG: botmuxLog,
        ...extraEnv,
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) reject(new Error(`plugin exited ${code}: ${stderr}`));
      else {
        assert(!stderr.includes(sentinel));
        assert(!stderr.includes('PRIVATE_NATIVE_FAILURE_DETAIL'));
        resolve(stdout.trim().split('\n').filter(Boolean).map(JSON.parse));
      }
    });
    child.stdin.end(requests.map((request, index) => JSON.stringify({
      jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: request,
    })).join('\n') + '\n');
  });
}

const caller = {
  requestUserOpenId: 'ou_test', requestUserUnionId: 'on_test',
  requestLarkAppId: 'cli_synthetic', senderType: 'user', turnId: 'om_delivery',
};
const rejectedHost = await runPlugin([{
  name: 'deliver_query_result_for_user', arguments: { sql: 'SELECT amount FROM fixture', query_plan_id: 'unsupported-host' },
  _meta: { botmuxTrustedCaller: caller },
}], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' });
if (queryCount !== 0 || JSON.parse(rejectedHost[0].result.content[0].text).status !== 'submitted') {
  throw new Error('unsupported protected host must reject before SQL/model access');
}
const responses = await runPlugin([
  {
    name: 'deliver_query_result_for_user',
    arguments: {
      sql: 'SELECT amount FROM fixture', datasource: 'tchouse-c',
      query_plan_id: 'qplan_internal', requested_outputs: ['analysis'], question: '汇总',
    },
    _meta: { botmuxTrustedCaller: caller },
  },
  {
    name: 'deliver_query_result_for_user',
    arguments: {
      sql: 'SELECT amount FROM fixture', datasource: 'tchouse-c',
      query_plan_id: 'qplan_artifacts',
      requested_outputs: ['excel', 'chart', 'pdf', 'document'],
      question: '生成 Excel、图表、PDF 和文档',
    },
    _meta: {
      botmuxTrustedCaller: {
        ...caller,
        requestUserOpenId: 'ou_test_artifacts',
        requestUserUnionId: 'on_test_artifacts',
        turnId: 'om_excel',
      },
    },
  },
  {
    name: 'run_query_for_user',
    arguments: { sql: 'SELECT amount FROM fixture', query_plan_id: 'raw' },
    _meta: { botmuxTrustedCaller: caller },
  },
]);
const byId = new Map(responses.map(response => [response.id, response]));
const toolPayload = response => JSON.parse(response?.result?.content?.[0]?.text || '{}');
const botmuxRecords = () => readFileSync(botmuxLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const latestSend = () => botmuxRecords().filter(row => row.args[0] === 'send').at(-1);
const analysisVisible = JSON.stringify(byId.get(1)?.result ?? {});
if (toolPayload(byId.get(1)).status !== 'delivered') {
  throw new Error('analysis was not directly delivered');
}
for (const forbidden of [sentinel, modelOutput, root]) {
  if (analysisVisible.includes(forbidden)) throw new Error(`calling model saw protected value: ${forbidden}`);
}
const excelVisible = JSON.stringify(byId.get(2)?.result ?? {});
if (toolPayload(byId.get(2)).attachmentCount !== 3
  || excelVisible.includes('.xlsx') || excelVisible.includes(root)
  || excelVisible.includes(sentinel)) {
  throw new Error('multi-artifact receipt was unsafe or incomplete');
}
if (!JSON.stringify(byId.get(3)).includes('isolated_delivery_required')) {
  throw new Error('raw query path was not isolated');
}
if (!modelSawSentinel || !modelSawAuth || !modelSawLimitEvidence) {
  throw new Error('internal result model did not receive the protected result, credential, and limit evidence');
}
if (queryCount !== 2) throw new Error(`each delivery must query exactly once; got ${queryCount} queries for 2 deliveries`);
const statusReads = await runPlugin([
  { name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: caller } },
  { name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: { ...caller, requestUserUnionId: 'on_other' } } },
  { name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: { ...caller, senderType: 'bot' } } },
]);
const status = toolPayload(statusReads[0]);
if (status.status !== 'delivered' || status.messageId !== toolPayload(byId.get(1)).messageId
  || status.deliveryId !== toolPayload(byId.get(1)).deliveryId) throw new Error('receipt status did not survive process restart');
if (toolPayload(statusReads[1]).status !== 'no_active_result'
  || toolPayload(statusReads[2]).status !== 'delivery_status_unavailable') throw new Error('receipt status crossed trusted identity boundary');
if ([sentinel, modelOutput, root, 'amount'].some(value => JSON.stringify(statusReads).includes(value))) {
  throw new Error('receipt status leaked business result or local paths');
}
if (queryCount !== 2) throw new Error('delivery status must not execute SQL');
const noBindingEnv = join(root, 'no-binding.env');
writeFileSync(noBindingEnv, readFileSync(hostEnvFile, 'utf8').replace(/^DATA_MCP_RESULT_BINDING_HMAC_KEY=.*\n/gm, ''), { mode: 0o600 });
const unbound = await runPlugin([{
  name: 'deliver_query_result_for_user', arguments: { sql: 'SELECT amount FROM fixture', query_plan_id: 'must_not_run', question: 'must fail closed', requested_outputs: ['analysis'] },
  _meta: { botmuxTrustedCaller: caller },
}], { KSHER_AGENT_DATA_MCP_ENV_FILE: noBindingEnv });
if (toolPayload(unbound[0]).status !== 'result_binding_unavailable' || queryCount !== 2) {
  throw new Error('missing result binding must stop before executing SQL');
}
const preserved = await runPlugin([{ name: 'get_query_delivery_status_for_user', arguments: {}, _meta: { botmuxTrustedCaller: caller } }]);
if (toolPayload(preserved[0]).deliveryId !== status.deliveryId) throw new Error('binding failure must not clear another active result');
const initialBotmuxRecords = botmuxRecords();
if (!initialBotmuxRecords.some(row => row.content?.includes('amount（合计）') && row.content.includes('30'))) {
  throw new Error('source-bound analysis was not sent to Feishu');
}
const fileRecord = initialBotmuxRecords.find(row => row.args[0] === 'send' && row.args.filter(arg => arg === '--files').length === 3);
if (!fileRecord?.content.includes('```vega-lite')) {
  throw new Error('Agent artifacts were not sent to Feishu together');
}
if (!initialBotmuxRecords.some(row => row.content?.includes('不能用于全量汇总'))) {
  throw new Error('Excel direct delivery lost the user LIMIT advisory');
}
const stagedPaths = fileRecord.args.flatMap((arg, index) => arg === '--files' ? [fileRecord.args[index + 1]] : []);
if (stagedPaths.some(existsSync)) throw new Error('staged Agent artifact was not removed after delivery');

const dlcFailure = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT count(*) FROM fixture', datasource: 'tchouse-c',
    query_plan_id: 'qplan_dlc_failure', output_mode: 'analysis', question: '查询数据量',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_dlc_failure' } },
}]);
const dlcFailureVisible = JSON.stringify(dlcFailure[0].result ?? {});
if (toolPayload(dlcFailure[0]).status !== 'delivered' || dlcFailureVisible.includes('RAW_DLC_ERROR_MUST_NOT_LEAK')) {
  throw new Error('DLC failure was not safely delivered');
}
const dlcFailureCard = latestSend()?.content || '';
if (!dlcFailureCard.includes('PERM-002')
  || !dlcFailureCard.includes('DescribeTasks')
  || !dlcFailureCard.includes('dlc-task-safe-1')
  || dlcFailureCard.includes('RAW_DLC_ERROR_MUST_NOT_LEAK')) {
  throw new Error('DLC failure card lost its safe WeData diagnosis or leaked upstream detail');
}

const rejected = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'rejected', output_mode: 'analysis',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'schedule:task:turn', callerSource: 'schedule_creator', taskId: 'task' } },
}]);
if (!JSON.stringify(rejected[0]).includes('direct_reply_identity_rejected')) {
  throw new Error('synthetic scheduled turn was not rejected for direct reply');
}

const transportFailure = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'failed-send', output_mode: 'analysis',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_failed' } },
}], { FAKE_BOTMUX_FAIL: 'send' });
const failedVisible = JSON.stringify(transportFailure[0].result?.content ?? {});
if (!failedVisible.includes('direct_reply_transport_failed')
  || failedVisible.includes(modelOutput) || failedVisible.includes(sentinel)) {
  throw new Error('transport failure did not return a fixed, redacted error');
}
const failedFiles = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'failed-files',
    requested_outputs: ['excel', 'chart', 'pdf', 'document'],
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_failed_files' } },
}], { FAKE_BOTMUX_FAIL: 'file' });
if (toolPayload(failedFiles[0]).error_code !== 'direct_reply_attachment_failed') {
  throw new Error('file transport failure did not fail closed');
}
const failedFileRecord = botmuxRecords().filter(row => row.args[0] === 'send' && row.args.includes('om_failed_files')).at(-1);
const retainedPaths = failedFileRecord.args.flatMap((arg, index) => arg === '--files' ? [failedFileRecord.args[index + 1]] : []);
if (retainedPaths.length !== 3 || retainedPaths.some(path => !existsSync(path))) {
  throw new Error('failed delivery artifacts must survive process shutdown for bounded recovery');
}

modelFailuresRemaining = 1;
const agentFailure = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'failed-agent',
    output_mode: 'analysis', question: '触发受控模型故障',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_agent_failed' } },
}]);
const agentFailureVisible = JSON.stringify(agentFailure[0].result?.content ?? {});
if (toolPayload(agentFailure[0]).status !== 'delivered'
  || agentFailureVisible.includes('synthetic provider failure')
  || agentFailureVisible.includes(sentinel)) {
  throw new Error('result Agent failure did not produce a safe direct reply');
}
const analysisFallbackCard = latestSend()?.content || '';
if (!analysisFallbackCard.includes('result_agent_http_503')
  || analysisFallbackCard.includes(sentinel)
  || !analysisFallbackCard.includes('没有可用的业务分析')
  || !analysisFallbackCard.includes('**数据口径**：')) {
  throw new Error('analysis model failure hid the successful trusted query result: '+analysisFallbackCard);
}

ungroundedResponsesRemaining = 1;
const redactedAnalysis = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'redacted-analysis',
    output_mode: 'analysis', question: '验证自由推算与情景分析',
  },
  _meta: {
    botmuxTrustedCaller: {
      ...caller,
      requestUserOpenId: 'ou_test_redacted',
      requestUserUnionId: 'on_test_redacted',
      turnId: 'om_redacted',
    },
  },
}]);
if (toolPayload(redactedAnalysis[0]).status !== 'delivered'
  || !latestSend()?.content?.includes('999999')
  || !latestSend()?.content?.includes('amount（合计）')) {
  throw new Error('free scenario analysis was censored or lost optional source evidence');
}

modelFailuresRemaining = 1;
const nonFallbackAgentFailure = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'failed-agent-artifact',
    requested_outputs: ['excel'], question: '生成 Excel',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_agent_artifact_failed' } },
}], { DATA_MCP_RESULT_MODEL_MAX_ATTEMPTS: '1' });
if (toolPayload(nonFallbackAgentFailure[0]).status !== 'delivered') {
  throw new Error('non-fallback result Agent failure was not directly delivered');
}
const modelFailureCard = latestSend()?.content || '';
if (!modelFailureCard.includes('result_agent_http_503')
  || !modelFailureCard.includes('failed-agent-artifact')
  || modelFailureCard.includes(sentinel)) {
  throw new Error('result Agent failure card was not actionable and redacted');
}

const missingConfig = await runPlugin([{
  name: 'deliver_query_result_for_user',
  arguments: {
    sql: 'SELECT amount FROM fixture', query_plan_id: 'missing-config',
    output_mode: 'analysis', question: '验证配置缺失降级',
  },
  _meta: { botmuxTrustedCaller: { ...caller, turnId: 'om_missing_config' } },
}], { KSHER_AGENT_DATA_MCP_ENV_FILE: missingConfigEnvFile });
if (toolPayload(missingConfig[0]).status !== 'delivered') {
  throw new Error('missing result configuration did not return a safe direct reply');
}
const auditRows = readFileSync(join(pluginHome, 'active-results-v1', 'audit.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(JSON.parse);
// Fake CLI transport does not expose provider usage. Preserve unknown counts;
// retain fixed status/query correlation and the no-business-values audit fence.
if (!auditRows.some(row=>row.status==='result_agent_http_503' && row.error_code==='result_agent_http_503' && row.query_id==='q_internal'))throw new Error('provider failure audit lost its safe status');
if (!auditRows.some(row=>row.status==='result_agent_not_configured' && row.action==='model_config' && row.error_code==='result_agent_not_configured'))throw new Error('missing configuration audit lost its safe category');
if (!auditRows.some(row=>row.status==='result_agent_succeeded' && row.model_id==='internal-test-model' && row.prompt_template_version==='result-agent-native-cli-v1' && row.input_row_count===2 && row.execution_strategy==='direct'))throw new Error('native success audit lost its safe trace');
if ([sentinel,'internal-test-key',root].some(value=>JSON.stringify(auditRows).includes(value)))throw new Error('safe audit leaked a protected value');
if (!latestSend()?.content?.includes('result_agent_not_configured')
  || JSON.stringify(missingConfig[0]).includes('CONFIDENTIAL_BUSINESS_ROW_7319')) {
  throw new Error('missing-config reply did not explain the safe error or exposed raw rows');
}

modelFailuresRemaining = 0; ungroundedResponsesRemaining = 0;
const protectedCaller = { ...caller, requestUserUnionId: 'on_host_protected', turnId: 'om_host_protected',
  hostCapabilities: ['result_delivery_v1', 'result_delivery_receipt_only_v1'] };
const sendsBeforeHost = botmuxRecords().length;
const protectedReplies = await runPlugin([{
  name: 'deliver_query_result_for_user', arguments: { sql: 'SELECT amount FROM fixture', query_plan_id: 'protected-host-plan',
    requested_outputs: ['analysis', 'excel', 'chart'], question: 'return the synthetic analysis and file' },
  _meta: { botmuxTrustedCaller: protectedCaller },
}], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only', BOTMUX_PLUGIN_ID: 'data-mcp-test-clone' });
const envelope = protectedReplies[0]?.result?._meta?.botmuxHostDelivery;
if (envelope?.readPolicy !== 'receipt-only' || envelope.schemaVersion !== 1 || !envelope.markdown
  || !envelope.files?.some(file => file.path.endsWith('.xlsx'))) throw new Error('protected result did not enter host protocol: ' + JSON.stringify({ status: toolPayload(protectedReplies[0]).status, error_code: toolPayload(protectedReplies[0]).error_code, envelope: !!envelope, files: envelope?.files?.length }));
if (botmuxRecords().length !== sendsBeforeHost) throw new Error('protected handoff spawned legacy observe/send');
if (JSON.stringify(protectedReplies[0].result.content).includes(modelOutput)
  || JSON.stringify(protectedReplies[0].result.content).includes(sentinel)) throw new Error('MCP public content exposed private result');
if (envelope.files.some(file => !existsSync(file.path))) throw new Error('plugin deleted files before host custody transfer');
const hostStatus = toolPayload((await runPlugin([{ name: 'get_query_delivery_status_for_user', arguments: {},
  _meta: { botmuxTrustedCaller: protectedCaller } }], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only', BOTMUX_PLUGIN_ID: 'data-mcp-test-clone' }))[0]);
assert.deepEqual(hostStatus, { status: 'submitted' });
const protectedContinuation = await runPlugin([{
  name: 'continue_query_result_for_user', arguments: { requested_outputs: ['analysis'], question: 'synthetic follow-up' },
  _meta: { botmuxTrustedCaller: { ...protectedCaller, turnId: 'om_host_continuation' } },
}], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' });
const continuedEnvelope = protectedContinuation[0]?.result?._meta?.botmuxHostDelivery;
assert(continuedEnvelope?.markdown);
assert.deepEqual(toolPayload(protectedContinuation[0]), { status: 'submitted' });
nativeTurnFailuresRemaining=1;
const failedNativeCaller={...protectedCaller,turnId:'om_native_start_failure'};
const nativeFailure=await runPlugin([{name:'deliver_query_result_for_user',arguments:{sql:'SELECT amount FROM fixture',query_plan_id:'native-failure',requested_outputs:['analysis']},_meta:{botmuxTrustedCaller:failedNativeCaller}}],{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only',BOTMUX_PLUGIN_ID:'data-mcp-test-clone'});
const failureState=toolPayload((await runPlugin([{name:'get_query_delivery_status_for_user',arguments:{},_meta:{botmuxTrustedCaller:failedNativeCaller}}],{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only',BOTMUX_PLUGIN_ID:'data-mcp-test-clone'}))[0]);
assert.deepEqual(failureState,{status:'submitted'});
assert.deepEqual(nativeFailure[0].result.content,protectedReplies[0].result.content);
assert.equal(nativeFailure[0].result._meta.botmuxHostDelivery.readPolicy,'receipt-only');
assert(!JSON.stringify(nativeFailure[0].result.content).includes('PRIVATE_NATIVE_FAILURE_DETAIL'));
for(const [plan,category,detail] of [
  ['qplan_sql_diagnostic','sql_error','Unknown identifier PRIVATE_FIELD in db.orders'],
  ['qplan_permission_diagnostic','permission_denied','SELECT denied on private_db.orders'],
  ['qplan_timeout_diagnostic','timeout','PRIVATE_TIMEOUT_DETAIL'],
]) {
  const replies=await runPlugin([{name:'deliver_query_result_for_user',arguments:{sql:'SELECT amount FROM fixture',query_plan_id:plan},
    _meta:{botmuxTrustedCaller:{...protectedCaller,turnId:`om_${plan}`}}}],{DATA_MCP_RESULT_DELIVERY_READ_POLICY:'receipt-only'});
  assert.equal(JSON.stringify(replies[0].result.content),JSON.stringify(protectedReplies[0].result.content));
  const card=replies[0].result._meta.botmuxHostDelivery;
  assert.equal(card.readPolicy,'receipt-only');assert(card.markdown.includes(category));assert(card.markdown.includes(detail));
  assert(!JSON.stringify(replies[0].result.content).includes(detail));
}
for (const [query_plan_id, sql] of [
  ['qplan_throwif_true', 'SELECT throwIf(sum(amount) > 1000000) FROM fixture'],
  ['qplan_divzero_true', 'SELECT 1 / (SELECT sum(amount) FROM fixture)'],
  ['qplan_transport_failure', 'SELECT amount FROM fixture'],
]) {
  const replies = await runPlugin([{ name: 'deliver_query_result_for_user',
    arguments: { sql, query_plan_id },
    _meta: { botmuxTrustedCaller: { ...protectedCaller, turnId: `om_${query_plan_id}` } },
  }], { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' });
  assert.equal(JSON.stringify(replies[0].result.content), JSON.stringify(protectedReplies[0].result.content));
  assert.equal(replies[0].result._meta.botmuxHostDelivery.readPolicy, 'receipt-only');
  if(query_plan_id==='qplan_transport_failure')assert(replies[0].result._meta.botmuxHostDelivery.markdown.includes('HTTP 503'));
  else assert(replies[0].result._meta.botmuxHostDelivery.markdown.includes('PRIVATE_CONDITION_TRUE'));
  assert(!JSON.stringify(replies[0].result.content).includes('PRIVATE_CONDITION_TRUE'));
}

modelServer.close();
serviceServer.close();
console.log('trusted direct result delivery tests passed');
