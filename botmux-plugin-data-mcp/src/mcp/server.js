import { startTaskDiagnosticCleanup } from '../result-agent/task-diagnostics.js';
import { safeQuantitativeAudit } from '../result-agent/quantitative-audit.js';
import { quantitativePolicyEnabled, assertQuantitativeSeal, appendQuantitativeStorageNotice } from '../result-agent/quantitative-verification.js';
import { privateToolForCurrentCall, runPrivateToolCall, cancelPrivateToolCall } from './private-lark-tools.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { receiptOnlyEnabled, receiptOnlyToolResult } from './receipt-only-egress.js';
import { userFailureMarkdown } from './user-failure-delivery.js';
import { prepareQueryExcelExport } from './query-excel-export.js';
import { resultExternalToolPolicy } from './external-tool-policy.js';
import {storageFailureCode} from './storage-outcome.js';
import {followupProcessingFailure} from './followup-processing-failure.js';
import {inspectRegisteredResources} from './registered-resource-inspection.js';
import { safeNativeTiming } from '../result-agent/native-timing.js';
import { requestServiceJson } from './service-transport.js';
import { sanitizeMetadataSearchResult } from './metadata-search-result.js';
import { safeValidationDiagnostics, validationExceptionGuidance, validationFailureReceipt } from './validation-diagnostics.js';
import { analysisOutcomeFor } from './analysis-outcome.js';
import { RESULT_PREPARATION_BUDGET_MS, RESULT_TOOL_TIMEOUT_MS } from '../result-agent/execution-budget.js';
import { safePlanningAudit, safeCompressionOutcome } from './planning-audit.js';
import { safeCompletenessFailure, normalizeResultRequirements, resultRequirementsSchema } from '../result-agent/result-requirements.js';
import { useProtectedHostDelivery, prepareHostResultDelivery } from './host-result-delivery.js';
import { isBoundScheduleCaller } from './scheduled-caller.js';
import { renderQueryContext } from '../result-agent/query-context.js';
import { createInterface } from 'node:readline';
import { existsSync, lstatSync, realpathSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ResultStore } from './result-store.js';
import { runIsolatedResultAgent } from './result-agent-client.js';
import { prepareModelCapacity } from '../result-agent/runtime.js';
import { startResultPreparation } from './result-preparation.js';
import { resolveSignedAppTestProfile, TEST_PROFILE_ALLOWED_KEYS } from './signed-app-profile.js';
import { deliverDirectLarkReply, DirectReplyError } from './direct-lark-reply.js';

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const DEFAULT_SERVICE_BASE_URL = 'http://127.0.0.1:8765';
const DEFAULT_SERVICE_SOCKET_PATH = join(homedir(), '.cache', 'ksher-agent-data-mcp', 'run', 'api.sock');
const INTERNAL_AUTH_HEADER = 'X-Internal-Auth';
const SENSITIVE_PROCESS_ENV_KEYS = [
  'DATA_MCP_INTERNAL_AUTH_TOKEN',
  'DATA_MCP_RESULT_MODEL_API_KEY',
  'DATA_MCP_RESULT_BINDING_HMAC_KEY',
  'TCHOUSE_D_PASSWORD',
];
const OUTBOUND_ARTIFACT_PREFIXES = ['data-mcp-', 'result-agent-'];
const OUTBOUND_STALE_AFTER_MS = RESULT_TOOL_TIMEOUT_MS + 5 * 60 * 1000;
const DELIVERY_BUDGET_MS = RESULT_PREPARATION_BUDGET_MS;
const DIRECT_DELIVERY_RESERVE_MS = 30_000;
const stagedOutboundArtifacts = new Set();
const directDeliveryQueues = new Map();
let hostEnvCache;
let packageVersionCache;
const modelEgressContext = new AsyncLocalStorage();

function assertNoSensitiveProcessEnv(env = process.env) {
  if (SENSITIVE_PROCESS_ENV_KEYS.some(key => Object.hasOwn(env, key))) {
    throw new Error(
      'Data MCP plugin refuses secrets in its process environment; '
      + 'use KSHER_AGENT_DATA_MCP_ENV_FILE',
    );
  }
}

assertNoSensitiveProcessEnv();

function removeStagedOutboundArtifacts() {
  for (const path of stagedOutboundArtifacts) {
    try { unlinkSync(path); } catch { /* already consumed or best-effort shutdown cleanup */ }
  }
  stagedOutboundArtifacts.clear();
}

function cleanupStaleOutboundArtifacts(now = Date.now()) {
  const pluginHome = process.env.BOTMUX_PLUGIN_HOME;
  if (!pluginHome) return;
  const configured=resolve(pluginHome,'outbound');
  if(!existsSync(configured))return;
  const directory=lstatSync(configured);
  if(!directory.isDirectory()||directory.isSymbolicLink())return;
  const outbound=realpathSync(configured);
  for (const name of readdirSync(outbound)) {
    if (!OUTBOUND_ARTIFACT_PREFIXES.some(prefix => name.startsWith(prefix) || name.startsWith(`.${prefix}`))) continue;
    const path = join(outbound, name);
    if (stagedOutboundArtifacts.has(path)) continue;
    try {
      if (now - statSync(path).mtimeMs >= OUTBOUND_STALE_AFTER_MS) unlinkSync(path);
    } catch { /* concurrent consumer or unrelated filesystem failure */ }
  }
}

cleanupStaleOutboundArtifacts();
// Failed artifacts survive a turn/process, but not indefinitely in a long-lived server.
const outboundSweep = setInterval(() => {
  try { cleanupStaleOutboundArtifacts(); }
  catch { console.error('[data-mcp] outbound cleanup failed'); }
}, 60_000);
outboundSweep.unref();
process.once('exit', removeStagedOutboundArtifacts);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    removeStagedOutboundArtifacts();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function ok(id, result) {
  const context = modelEgressContext.getStore();
  send({ jsonrpc: '2.0', id, result: context?.protected
    ? receiptOnlyToolResult(context.name, result, context.caller) : result });
}

function error(id, code, message, data) {
  send({
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  });
}

function trustedCallerFrom(request) {
  const caller = request.params?._meta?.botmuxTrustedCaller;
  if (!caller || typeof caller !== 'object' || Array.isArray(caller)) {
    // Fail closed. The host is the only party that can state who the caller is;
    // there is deliberately no file-based fallback. The previous one read
    // `<dataDir>/trusted-turns/<BOTMUX_SESSION_ID>.json`, whose directory is
    // world-readable and whose name is derived from a plaintext session id — any
    // process running as the same user could write another session's file and be
    // served as that person, with the audit trail pointing at them.
    return null;
  }
  return normalizeTrustedCaller(caller, 'gateway_meta');
}

function normalizeTrustedCaller(caller, source) {
  const requestUserOpenId = typeof caller.requestUserOpenId === 'string'
    ? caller.requestUserOpenId
    : undefined;
  const requestUserUnionId = typeof caller.requestUserUnionId === 'string'
    ? caller.requestUserUnionId
    : undefined;
  const requestLarkAppId = typeof caller.requestLarkAppId === 'string'
    ? caller.requestLarkAppId
    : undefined;
  const turnId = typeof caller.turnId === 'string' ? caller.turnId : undefined;
  const callerSource = typeof caller.source === 'string'
    ? caller.source
    : typeof caller.callerSource === 'string'
      ? caller.callerSource
      : typeof caller.caller_source === 'string'
        ? caller.caller_source
        : undefined;
  const senderType = typeof caller.senderType === 'string'
    ? caller.senderType
    : typeof caller.sender_type === 'string'
      ? caller.sender_type
      : undefined;
  const taskId = typeof caller.taskId === 'string'
    ? caller.taskId
    : typeof caller.callerTaskId === 'string'
      ? caller.callerTaskId
      : typeof caller.caller_task_id === 'string'
        ? caller.caller_task_id
        : undefined;
  const capturedAt = typeof caller.capturedAt === 'string'
    ? caller.capturedAt
    : typeof caller.captured_at === 'string'
      ? caller.captured_at
      : undefined;
  const dispatchAttempt = Number.isSafeInteger(caller.dispatchAttempt)
    ? caller.dispatchAttempt
    : undefined;
  const hostCapabilities = Array.isArray(caller.hostCapabilities)
    ? caller.hostCapabilities.filter(value => typeof value === 'string')
    : [];
  if (!requestUserOpenId && !requestUserUnionId) return null;
  return {
    source,
    ...(requestUserOpenId ? { requestUserOpenId } : {}),
    ...(requestUserUnionId ? { requestUserUnionId } : {}),
    ...(requestLarkAppId ? { requestLarkAppId } : {}),
    ...(callerSource ? { callerSource } : {}),
    ...(senderType ? { senderType } : {}),
    ...(taskId ? { taskId } : {}),
    ...(capturedAt ? { capturedAt } : {}),
    ...(turnId ? { turnId } : {}),
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    hostCapabilities,
  };
}

function botmuxDataDir() {
  if (process.env.SESSION_DATA_DIR) return process.env.SESSION_DATA_DIR;

  const configDir = join(homedir(), '.botmux');
  const fallback = join(configDir, 'data');
  try {
    const breadcrumb = readFileSync(join(configDir, '.data-dir'), 'utf8').trim();
    if (breadcrumb && existsSync(breadcrumb)) {
      if (existsSync(join(breadcrumb, 'sessions.json'))) return breadcrumb;
      try {
        if (readdirSync(breadcrumb).some(file => file.startsWith('sessions-') && file.endsWith('.json'))) {
          return breadcrumb;
        }
      } catch {
        // Fall through to the default BotMux data dir.
      }
    }
  } catch {
    // Missing breadcrumb is normal.
  }
  return fallback;
}

function hostEnvPath() {
  return process.env.KSHER_AGENT_DATA_MCP_ENV_FILE
    || join(homedir(), '.config', 'ksher-agent-data-mcp', 'env');
}

function parseHostEnvLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
  if (!match) return null;
  let value = match[2].trim();
  if (
    (value.startsWith("'") && value.endsWith("'"))
    || (value.startsWith('"') && value.endsWith('"'))
  ) {
    value = value.slice(1, -1);
  }
  return [match[1], value];
}

function hostEnv() {
  if (hostEnvCache) return hostEnvCache;
  const values = {};
  try {
    const text = readFileSync(hostEnvPath(), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const entry = parseHostEnvLine(line);
      if (entry) values[entry[0]] = entry[1];
    }
  } catch {
    // Host env file is optional. Missing values are handled by callers.
  }
  hostEnvCache = values;
  return hostEnvCache;
}

function configValue(name) {
  const fromProcess = process.env[name];
  if (typeof fromProcess === 'string' && fromProcess) return fromProcess;
  const fromHostFile = hostEnv()[name];
  return typeof fromHostFile === 'string' && fromHostFile ? fromHostFile : undefined;
}

function hostOnlyConfigValue(name) {
  const fromHostFile = hostEnv()[name];
  return typeof fromHostFile === 'string' && fromHostFile ? fromHostFile : undefined;
}

if (configValue('DATA_MCP_RESULT_MODEL_TEST_EXCEPTION')) {
  console.error('[data-mcp] WARN test-only result model endpoint exception is configured');
}
if (process.env.DATA_MCP_TEST_PROFILE_APP_ID || process.env.DATA_MCP_TEST_PROFILE_ENV_FILE) {
  console.error(
    '[data-mcp] WARN process-level signed-app test profile selectors are ignored; '
    + 'configure them in KSHER_AGENT_DATA_MCP_ENV_FILE',
  );
}
if (hostOnlyConfigValue('DATA_MCP_TEST_PROFILE_APP_ID')
  || hostOnlyConfigValue('DATA_MCP_TEST_PROFILE_ENV_FILE')) {
  console.error('[data-mcp] WARN signed-app test profile selection is configured');
}

function runtimeConfigForCaller(caller) {
  const profile = resolveSignedAppTestProfile(caller, {
    DATA_MCP_TEST_PROFILE_APP_ID: hostOnlyConfigValue('DATA_MCP_TEST_PROFILE_APP_ID'),
    DATA_MCP_TEST_PROFILE_ENV_FILE: hostOnlyConfigValue('DATA_MCP_TEST_PROFILE_ENV_FILE'),
  });
  return Object.freeze({
    testProfileSelected: profile !== undefined,
    value(name) {
      if (profile && TEST_PROFILE_ALLOWED_KEYS.has(name)) {
        const override = profile[name];
        return typeof override === 'string' && override ? override : undefined;
      }
      return configValue(name);
    },
  });
}

const hostRuntimeConfig = Object.freeze({
  testProfileSelected: false,
  value: configValue,
});
// Expire an existing TEST diagnostic store even after restart with the write gate off.
// This never creates an off-path store or grants any task permission to retain data.
if(nonBlankProcessEnv('BOTMUX_PLUGIN_HOME')) startTaskDiagnosticCleanup({pluginHome:nonBlankProcessEnv('BOTMUX_PLUGIN_HOME'),runtimeConfig:hostRuntimeConfig,numericVerification:false});

function enabledDatasourceIds() {
  const configured = configValue('DATA_MCP_ENABLED_DATASOURCES') || 'tchouse-c';
  const values = configured
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => /^[a-z0-9][a-z0-9-]*$/.test(value));
  return [...new Set(values.length ? values : ['tchouse-c'])];
}

function defaultDatasourceId(datasourceIds) {
  return datasourceIds.includes('tchouse-c') ? 'tchouse-c' : datasourceIds[0];
}
function nonBlankProcessEnv(name) {
  // Security boundary: query-plan context must come from the host-owned child
  // process environment. Do not replace this with configValue(), whose local
  // host-env-file fallback is valid for service config but not caller context.
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function dataMcpModelMode() {
  const mode = nonBlankProcessEnv('DATA_MCP_MODEL_MODE') ?? 'single';
  if (mode !== 'single' && mode !== 'dual') {
    throw new Error('data_mcp_model_mode_invalid');
  }
  return mode;
}

function resultStoreFor(caller) {
  const pluginHome = nonBlankProcessEnv('BOTMUX_PLUGIN_HOME');
  const secret = hostEnv().DATA_MCP_RESULT_BINDING_HMAC_KEY;
  if (!pluginHome || typeof secret !== 'string' || secret.length < 32) {
    throw new Error('result_store_not_configured');
  }
  return new ResultStore({
    pluginHome,
    secret,
    config: {
      idleTtlMs: configValue('DATA_MCP_RESULT_IDLE_TTL_MS'),
      absoluteTtlMs: configValue('DATA_MCP_RESULT_ABSOLUTE_TTL_MS'),
      maxResultBytes: configValue('DATA_MCP_RESULT_MAX_BYTES'),
      maxTotalBytes: configValue('DATA_MCP_RESULT_MAX_TOTAL_BYTES'),
      resourceAuditMaxBytes: configValue('DATA_MCP_RESOURCE_AUDIT_MAX_BYTES'),
      maxOwnerBytes: configValue('DATA_MCP_RESULT_MAX_OWNER_BYTES'),
    },
  });
}

function activeResultIdentity(caller) {
  const sessionId = nonBlankProcessEnv('BOTMUX_SESSION_ID');
  if (
    !isTrustedHumanOrSchedule(caller) || scheduleTurnBindingIssue(caller)
    || !caller.requestUserUnionId
    || !caller.requestLarkAppId
    || !sessionId
  ) {
    throw new Error('followup_identity_required');
  }
  return {
    unionId: caller.requestUserUnionId,
    appId: caller.requestLarkAppId,
    sessionId,
  };
}

function trustedQueryPlanContext() {
  const sessionId = nonBlankProcessEnv('BOTMUX_SESSION_ID');
  if (sessionId) return { id: sessionId, source: 'session' };

  const executionId = nonBlankProcessEnv('BOTMUX_EXECUTION_ID');
  return executionId ? { id: executionId, source: 'execution' } : undefined;
}

function maskValue(value) {
  if (typeof value !== 'string' || !value) return undefined;
  if (value.length <= 10) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function packageVersion() {
  if (packageVersionCache) return packageVersionCache;
  for (const relativePath of ['../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(relativePath, import.meta.url), 'utf8'));
      if (typeof pkg.version === 'string' && pkg.version) {
        packageVersionCache = pkg.version;
        return packageVersionCache;
      }
    } catch {
      // Try the next package metadata location.
    }
  }
  return 'unknown';
}

function callerDiagnostic(caller) {
  return {
    source: caller.source,
    callerSource: caller.callerSource ?? null,
    senderType: caller.senderType ?? 'unknown_legacy',
    taskId: caller.taskId ?? null,
    turnId: caller.turnId ?? null,
    capturedAt: caller.capturedAt ?? null,
    hasOpenId: !!caller.requestUserOpenId,
    hasUnionId: !!caller.requestUserUnionId,
    hasLarkAppId: !!caller.requestLarkAppId,
    ...(caller.requestUserOpenId ? { requestUserOpenIdMasked: maskValue(caller.requestUserOpenId) } : {}),
    ...(caller.requestUserUnionId ? { requestUserUnionIdMasked: maskValue(caller.requestUserUnionId) } : {}),
    ...(caller.requestLarkAppId ? { requestLarkAppId: caller.requestLarkAppId } : {}),
  };
}

function isTrustedHumanOrSchedule(caller) {
  const scheduleSource = caller.callerSource === 'schedule_creator';
  const senderType = caller.senderType;
  // The host injects source/task identifiers for scheduled turns. Binding and
  // current-run authority remain enforced by the dedicated binding/host gates.
  return senderType === 'user' || (scheduleSource && !!caller.taskId);
}

function scheduleTurnBindingIssue(caller) {
  const scheduleSource = caller.callerSource === 'schedule_creator';
  const turnId = typeof caller.turnId === 'string' ? caller.turnId : '';

  if (scheduleSource) {
    if (!isBoundScheduleCaller(caller)) {
      return {
        status: 'validation_error',
        result_class: 'policy_error',
        message: '定时任务身份与当前执行轮次不一致，拒绝访问 Data MCP',
        issues: [{
          code: 'schedule_turn_identity_mismatch',
          severity: 'error',
          message: 'caller_source=schedule_creator 时，turn_id 必须是 schedule:<task_id>:<turn>，且 task_id 必须完全一致',
          suggested_action: '请等待当前会话空闲后重试，或为不同创建人的定时任务使用独立话题会话',
        }],
        permission_scope: 'user_identity',
        audit_context: auditContext(caller),
      };
    }
  } else if (turnId.startsWith('schedule:')) {
    return {
      status: 'validation_error',
      result_class: 'policy_error',
      message: '定时任务轮次缺少可信 schedule_creator 身份来源，拒绝访问 Data MCP',
      issues: [{
        code: 'schedule_turn_source_mismatch',
        severity: 'error',
        message: 'turn_id 以 schedule: 开头时，caller_source 必须是 schedule_creator',
        suggested_action: '请由 Botmux 定时任务宿主重新注入可信调用身份',
      }],
      permission_scope: 'user_identity',
      audit_context: auditContext(caller),
    };
  }

  return null;
}

function callerPolicyIssue(caller) {
  if (!isTrustedHumanOrSchedule(caller)) {
    return {
      status: 'validation_error',
      message: '当前调用方不是受信任的真实用户或定时任务来源，拒绝执行数据查询',
      issues: [{
        code: 'trusted_human_or_schedule_required',
        severity: 'error',
        message: '查询/导出工具只允许 senderType=user，或 caller_source=schedule_creator 且 caller_task_id 非空',
        suggested_action: '请由真实用户重新触发；旧宿主 senderType=unknown_legacy 时不会执行明细查询或导出',
      }],
      permission_scope: 'user_identity',
      audit_context: auditContext(caller),
    };
  }

  return null;
}

function redactSchemaDetailsForUntrustedCaller(body, caller) {
  if (isTrustedHumanOrSchedule(caller) || !body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  return collapsedValidationDetail(caller);
}

function collapsedValidationDetail(caller) {
  return {
    status: 'validation_error',
    schema_detail_redacted: true,
    permission_scope: 'user_identity',
    issues: [{
      code: 'trusted_human_or_schedule_required',
      severity: 'error',
      message: 'validate_sql_for_user 在非受信任真实用户或定时任务来源下不会返回表权限、表名、列名或 SQL 归一化结果',
      suggested_action: '请由真实用户重新触发；旧宿主 senderType=unknown_legacy 时 validate 只返回固定拒绝形态',
    }],
    audit_context: auditContext(caller),
  };
}

// These service issue classes can contain raw parser/driver exceptions. Keep
// actionable fixed guidance, while preserving controlled table/partition
// diagnostics such as missing_partition_filter and unknown_table.
function sanitizeValidationResult(body, sql, includeMaskedMessage = false) {
  if (!body || body.status !== 'success') {
    const sourceIssues = Array.isArray(body?.issues) ? body.issues : [];
    const issues = sourceIssues.slice(0, 20).flatMap(issue => {
        if (!issue || typeof issue !== 'object' || Array.isArray(issue)) return [];
        const code = typeof issue.code === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(issue.code)
          ? issue.code : null;
        if (!code) return [];
        const guidance = validationExceptionGuidance(issue);
        const diagnostics = safeValidationDiagnostics(issue, sql);
        if (!includeMaskedMessage) delete diagnostics.masked_message;
        return [{
          code,
          severity: typeof issue.severity === 'string' && /^[a-z]{1,20}$/.test(issue.severity)
            ? issue.severity : 'error',
          ...diagnostics,
          ...(guidance || {
            ...(typeof issue.message === 'string' && issue.message.length <= 500 ? {message:issue.message} : {}),
            ...(typeof issue.suggested_action === 'string' && issue.suggested_action.length <= 500 ? {suggested_action:issue.suggested_action} : {}),
          }),
        }];
      });
    const directCode = typeof body?.error_code === 'string'
      && /^[A-Za-z0-9_.-]{1,128}$/.test(body.error_code)
      ? body.error_code : null;
    return {
      status: 'validation_error',
      error_code: sourceIssues.length > 1 ? 'sql_validation_failed'
        : directCode || (issues.length === 1 ? issues[0].code : 'sql_validation_failed'),
      message: sourceIssues.length === 1 && issues.length === 1 && issues[0].message
        ? issues[0].message : 'SQL 校验失败，请根据安全问题码修正后重新校验',
      ...(sourceIssues.length > issues.length ? { omitted_issue_count: sourceIssues.length - issues.length } : {}),
      ...(issues.length ? { issues } : {}),
    };
  }
  const result = {
    status: 'success',
    datasource: typeof body.datasource === 'string' ? body.datasource : 'tchouse-c',
    tables: Array.isArray(body.tables) ? body.tables.filter(value => typeof value === 'string') : [],
    columns: Array.isArray(body.columns) ? body.columns.filter(value => typeof value === 'string') : [],
  };
  if (typeof body.normalized_sql === 'string') result.normalized_sql = body.normalized_sql;
  if (typeof body.query_plan_id === 'string') result.query_plan_id = body.query_plan_id;
  if (typeof body.execution_mode === 'string') result.execution_mode = body.execution_mode;
  return result;
}

function redactHttpErrorDetail(kind, caller) {
  if (kind === 'validate' && !isTrustedHumanOrSchedule(caller)) return collapsedValidationDetail(caller);
  return {
    status: 'error',
    upstream_detail_redacted: true,
    audit_context: auditContext(caller),
  };
}

function auditContext(caller) {
  return {
    caller_source: caller.callerSource ?? null,
    sender_type: caller.senderType ?? 'unknown_legacy',
    task_id: caller.taskId ?? null,
    turn_id: caller.turnId ?? null,
    captured_at: caller.capturedAt ?? null,
  };
}

function toolText(text) {
  return { content: [{ type: 'text', text }] };
}

function jsonTool(value) {
  return toolText(JSON.stringify(value, null, 2));
}

function argsFrom(request) {
  return request.params?.arguments && typeof request.params.arguments === 'object'
    ? request.params.arguments
    : {};
}

function serviceBaseUrl(runtimeConfig) {
  return (runtimeConfig.value('DATA_MCP_SERVICE_BASE_URL') || DEFAULT_SERVICE_BASE_URL).replace(/\/+$/, '');
}

function explicitServiceEndpoint(kind, runtimeConfig) {
  // A selected profile's dedicated Unix socket is the complete service
  // boundary. Never let a default-profile per-tool URL bypass it.
  if (runtimeConfig.testProfileSelected) return undefined;
  if (kind === 'validate') {
    return runtimeConfig.value('DATA_MCP_VALIDATE_SQL_ENDPOINT');
  } else if (kind === 'run') {
    return runtimeConfig.value('DATA_MCP_RUN_QUERY_ENDPOINT') || runtimeConfig.value('DATA_MCP_QUERY_ENDPOINT');
  }
  // Snapshot endpoints deliberately have no per-tool environment override.
  // They must use the same private Unix-socket service boundary as the other tools.
  return undefined;
}

function servicePath(kind) {
  if (kind === 'export') return '/agent/export-query-excel-file';
  if (kind === 'validate') return '/agent/validate-sql';
  if (kind === 'run') return '/agent/run-query';
  if (kind === 'refreshSnapshot') return '/agent/refresh-metadata-snapshot';
  if (kind === 'searchSnapshot') return '/agent/search-metadata-snapshot';
  if (kind === 'searchDlcTables') return '/agent/search-dlc-tables';
  if (kind === 'subjectsByTable') return '/agent/inspect-ck-subjects-by-table';
  if (kind === 'resourcesBySubject') return '/agent/inspect-ck-resources-by-subject';
  if (kind === 'defaultRoleBaseline') return '/agent/audit-ck-default-role-baseline';
  throw new Error(`unsupported_service_kind:${String(kind)}`);
}

function serviceEndpoint(kind, runtimeConfig) {
  const explicit = explicitServiceEndpoint(kind, runtimeConfig);
  if (explicit) return explicit;
  return `${serviceBaseUrl(runtimeConfig)}${servicePath(kind)}`;
}

function serviceSocketPath(runtimeConfig) {
  const socketPath = runtimeConfig.value('DATA_MCP_SERVICE_SOCKET_PATH');
  if (socketPath === 'disabled') return undefined;
  return socketPath || DEFAULT_SERVICE_SOCKET_PATH;
}

function serviceHeaders(runtimeConfig) {
  const headers = { 'content-type': 'application/json' };
  const token = runtimeConfig
    ? runtimeConfig.value('DATA_MCP_INTERNAL_AUTH_TOKEN')
    : hostEnv().DATA_MCP_INTERNAL_AUTH_TOKEN;
  if (token) {
    headers[INTERNAL_AUTH_HEADER] = token;
  }
  return headers;
}

function postJsonOverUnixSocket(socketPath, path, payload, runtimeConfig) {
  return requestServiceJson({socketPath,path,payload,headers:serviceHeaders(runtimeConfig)});
}

function postJsonOverUrl(endpoint, payload, runtimeConfig) {
  if (endpoint.startsWith('data:')) {
    return fetch(endpoint, {
      method: 'POST',
      headers: serviceHeaders(runtimeConfig),
      body: JSON.stringify(payload),
    });
  }
  return requestServiceJson({url:endpoint,payload,headers:serviceHeaders(runtimeConfig)});
}

function discardStagedOutboundArtifact(path) {
  if (!path) return;
  stagedOutboundArtifacts.delete(path);
  try { unlinkSync(path); } catch { /* already consumed or absent */ }
}

function requestedOutputs(args) {
  if (Array.isArray(args.requested_outputs)) return args.requested_outputs;
  if (args.output_mode === 'excel') return ['excel'];
  if (args.output_mode === 'pdf') return ['pdf'];
  if (args.output_mode === 'chart') return ['chart'];
  if (args.output_mode === 'document' || args.output_mode === 'feishu_doc') return ['document'];
  return ['analysis'];
}

async function runResultAgent(result, args, runtimeConfig, timeoutMs, modelCapacity, toolPolicy) {
  const resourceActor = privateToolForCurrentCall()?.resourceActor;
  const registered = toolPolicy?.privateResourceContext(privateToolForCurrentCall());
  const resourceHint = resourceActor?.mode === 'bot' ? `\n\n飞书资源身份由宿主固定为当前机器人应用 ${resourceActor.appId}；使用同一通用 lark-cli --as bot。创建、读取、字段、记录及转交均使用原工具，不执行删除或隐含删除的复合快捷命令。转交只能给当前真实提问人：member_type=openid、member_id=${resourceActor.ownerOpenId}；type=bitable、remove_old_owner=false、old_owner_perm=edit、stay_put=false。资源范围由宿主的签名创建 ACK 和当前结果版本核验，不限于本轮新建。按各步实际 ACK 报告，不得把存在当作写入或转交完成。缺应用权限时报告实际权限错误，不申请个人 OAuth。` : '';
  const checkpointHint = registered ? `\n\n受信资源定位（不是完成证明或执行授权）：${JSON.stringify(registered)}。优先核验并使用已登记资源，不能为绕过未知步骤而重建。旧未决请求保持隔离，不重放；请求受控工具时由宿主独立核验当前身份、授权、目标及防重复状态。` : '';
  const originalQuestion = typeof args.question === 'string' && args.question.trim()
    ? args.question.trim() + resourceHint + checkpointHint : '请基于本次查询结果生成用户要求的产物' + resourceHint + checkpointHint;
  const turnContext = modelEgressContext.getStore();
  const numericVerification = quantitativePolicyEnabled({ protectedResult: turnContext?.protected, appId: turnContext?.appId, runtimeConfig });
  const authored = await runIsolatedResultAgent({
    numericVerification,
    trustedAppId: turnContext?.appId,
    result,
    question: toolPolicy?.blocked ? `${originalQuestion}\n\n宿主恢复约束：此前外部写入的副作用仍未确认。可信只读调用和本地分析/文件可继续。外部写入必须经过现有受控工具的身份、资源目标和意图核验；未知或已执行的同一请求不得重放。所需安全凭证或通道缺失则停止。不由模型换 ID 或清除旧未决。按本轮实际 ACK 报告完成或缺项，并单独保留旧外部操作未知；整体 degraded 不代表本轮所有产物失败。` : originalQuestion,
    trustedResourceUrls: registered?.url ? [registered.url] : [],
    requestedOutputs: requestedOutputs(args),
    analysisDetail: args.analysis_detail,
    resultRequirements: args.result_requirements,
    runtimeConfig,
    pluginHome: nonBlankProcessEnv('BOTMUX_PLUGIN_HOME'),
    onTestExceptionUsed: hostname => resultStoreFor().auditModelEndpointException(hostname),
    timeoutMs,
    modelCapacity,
    executeHostTool: toolPolicy ? toolPolicy.wrap(privateToolForCurrentCall()) : privateToolForCurrentCall(),
  });
  if (numericVerification && !authored.quantitativeSeal) throw new Error('result_agent_numeric_seal_missing');
  assertQuantitativeSeal(authored);
  return authored;
}


function resultAgentAuditDetail(trace, result) {
  const detail = trace && typeof trace === 'object' && !Array.isArray(trace) ? trace : {};
  return {
    stage: 'result_agent',
    action: 'model_request',
    queryId: result?.query_id,
    providerTaskId: result?.datasource === 'dlc' ? result.query_id : undefined,
    modelId: detail.modelId,
    responseModel: detail.responseModel,
    endpointHost: detail.endpointHost,
    requestId: detail.requestId,
    promptTemplateVersion: detail.promptTemplateVersion,
    promptTemplateHash: detail.promptTemplateHash,
    inputHash: detail.inputHash,
    outputHash: detail.outputHash,
    inputRowCount: detail.inputRowCount,
    inputEncoding: detail.inputEncoding, inputBytes: detail.inputBytes,
    ...safePlanningAudit(detail),
    executionStrategy:detail.executionStrategy, originalInputBytes:detail.originalInputBytes,originalInputTokens:detail.originalInputTokens,
    sourceInputHash:detail.sourceInputHash,chunkCoverageHash:detail.chunkCoverageHash,
    chunkCount:detail.chunkCount,chunkSucceeded:detail.chunkSucceeded,chunkRetries:detail.chunkRetries,
    chunkSourceUnits:detail.chunkSourceUnits,chunkCoveredUnits:detail.chunkCoveredUnits,chunkPlanPreflights:detail.chunkPlanPreflights,
    chunkWallTimeMs:detail.chunkWallTimeMs,chunkEvidenceRounds:detail.chunkEvidenceRounds,
    completenessStatus: detail.completenessStatus, completenessFailure:safeCompletenessFailure(detail.completenessFailure), expectedSummaryRows: detail.expectedSummaryRows, actualSummaryRows: detail.actualSummaryRows,
    tokenBudgetStatus: detail.tokenBudgetStatus, tokenBudgetMargin: detail.tokenBudgetMargin, modelBudgetPreflights: detail.modelBudgetPreflights,
    providerErrorCategory: detail.providerErrorCategory,
    contextLimitTokens: detail.contextLimitTokens, inputTokens: detail.inputTokens,
    modelBudgetReductions: detail.modelBudgetReductions,
    latencyMs: detail.latencyMs,
    ...safeNativeTiming(detail),
    analysisHelperUsage: detail.analysisHelperUsage,
    ...safeQuantitativeAudit(detail),
    httpStatus: detail.httpStatus,
    modelAttemptCount: detail.modelAttemptCount,
    modelRetriesUsed: detail.modelRetriesUsed,
    modelRepairCount: Number.isSafeInteger(detail.modelRepairCount)
      ? detail.modelRepairCount
      : Number.isSafeInteger(detail.modelAttemptCount) ? 0 : undefined,
    modelBudgetExpansions: detail.modelBudgetExpansions, modelPlanningRounds: detail.modelPlanningRounds,
    modelMaxTokens: detail.modelMaxTokens, modelTokenCap: detail.modelTokenCap,
    modelEnableThinking: detail.modelEnableThinking, modelTemperature: detail.modelTemperature,
    promptTokens: detail.promptTokens, completionTokens: detail.completionTokens,
    cachedPromptTokens: detail.cachedPromptTokens,
    reasoningTokens: detail.reasoningTokens, finishReason: detail.finishReason,
    analysisRedactionUsed: detail.analysisRedactionUsed,
  };
}


function resultAgentAuditStatus(error) {
  const code = error instanceof Error ? error.message : '';
  const safeCodes = new Set([
    'result_agent_chunk_failed', 'result_agent_chunk_limit_exceeded', 'result_agent_chunk_source_limit_exceeded',
    'result_agent_chunk_unit_too_large', 'result_agent_chunk_coverage_invalid', 'result_agent_chunk_evidence_limit_exceeded',
    'result_agent_invalid_chunk_config', 'result_agent_invalid_chunk_facts', 'result_agent_invalid_chunk_evidence',
    'result_agent_result_incomplete', 'result_agent_context_budget_exceeded', 'result_agent_token_budget_unavailable', 'result_agent_invalid_result_requirements',
    'result_agent_output_truncated', 'result_agent_invalid_model_config', 'result_agent_invalid_retry_config',
    'result_agent_numeric_validation_failed', 'result_agent_numeric_verifier_failed',
    'result_agent_model_request_failed', 'result_agent_model_request_timeout',
    'result_agent_numeric_seal_missing', 'result_agent_numeric_seal_changed',
    'result_agent_numeric_artifact_invalid', 'result_agent_numeric_artifact_changed',
    'result_agent_numeric_artifact_capacity', 'result_agent_numeric_chart_invalid',
    'result_agent_free_text_not_allowed',
    'result_agent_invalid_analysis_detail',
    'result_agent_not_configured',
    'result_agent_endpoint_not_allowed',
    'result_agent_payload_too_large',
    'result_agent_invalid_json',
    'result_agent_invalid_response',
    'result_agent_context_invalid',
    'result_agent_schema_missing',
    'result_agent_invalid_rows',
    'result_agent_external_tool_outcome_unknown',
    'result_agent_timeout','result_agent_view_limit_exceeded','result_agent_invalid_context_mode',
    'result_agent_ipc_payload_too_large', 'result_agent_ipc_response_too_large',
    'result_agent_transfer_invalid','result_agent_transfer_too_large','result_agent_transfer_write_failed',
    'result_agent_ipc_invalid_response',
    'result_agent_worker_failed',
    'result_agent_cli_unsafe_directory', 'result_agent_cli_input_changed',
    'result_agent_cli_invalid_reply', 'result_agent_cli_snapshot_failed',
    'result_agent_cli_invalid_task', 'result_agent_cli_invalid_preview_command',
    'result_agent_cli_invalid_runtime_roots', 'result_agent_cli_invalid_provider_request',
    'result_agent_cli_process_exited', 'result_agent_cli_rpc_failed',
    'result_agent_cli_stopped', 'result_agent_cli_turn_failed',
    'result_agent_claude_protocol_invalid', 'result_agent_claude_provider_invalid', 'result_agent_claude_inference_failed',
    'result_agent_process_isolation_failed',
    'result_agent_context_missing',
    'result_model_network_not_private',
    'result_agent_ungrounded_analysis',
    'result_agent_evidence_required',
    'result_agent_invalid_analysis_markdown',
    'result_agent_invalid_analysis_presentation',
    'result_agent_invalid_analysis_table',
    'result_agent_complex_table_requires_summary',
    'result_agent_display_labels_required',
    'result_agent_invalid_calculations',
    'result_agent_invalid_calculation_operation',
    'result_agent_invalid_calculation_operand',
    'result_agent_invalid_calculation_value',
    'result_agent_invalid_calculation_precision',
    'result_agent_invalid_calculation_label',
  ]);
  if (/^result_agent_http_[1-5][0-9]{2}$/.test(code)) return code;
  return safeCodes.has(code) ? code : 'result_agent_failed';
}

function resultAgentAuditAction(errorCode) {
  if(errorCode==='result_agent_result_incomplete'||errorCode==='result_agent_invalid_result_requirements') return 'result_validation';
  if(errorCode.includes('chunk_')) return 'chunk_analysis';
  if(errorCode==='result_agent_context_budget_exceeded'||errorCode==='result_agent_token_budget_unavailable') return 'input_budget';
  if (['result_agent_not_configured', 'result_agent_invalid_model_config', 'result_agent_invalid_retry_config'].includes(errorCode)) return 'model_config';
  if (errorCode === 'result_agent_endpoint_not_allowed'
    || errorCode === 'result_model_network_not_private') return 'endpoint_validation';
  if (errorCode === 'result_agent_timeout' || errorCode === 'result_agent_output_truncated' || errorCode.startsWith('result_agent_http_')) return 'model_request';
  if (errorCode.includes('context') || errorCode.includes('schema') || errorCode.includes('rows')) {
    return 'result_validation';
  }
  if (errorCode.includes('transfer') || errorCode.includes('ipc') || errorCode.includes('worker') || errorCode.includes('process_isolation')) {
    return 'worker_isolation';
  }
  return 'result_processing';
}

function markdownCell(value) {
  if (value === null || value === undefined) return 'NULL';
  if (!['string', 'number', 'boolean', 'bigint'].includes(typeof value)) {
    throw new Error('deterministic_fallback_unsupported_value');
  }
  const text = String(value);
  if (text.length > 500) throw new Error('deterministic_fallback_value_too_large');
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '\\|')
    .replace(/[\r\n]+/g, ' ');
}

function deterministicContextLines(result) {
  return renderQueryContext(result?.result_context);
}

function deterministicAnalysisFallback(result, args, errorCode, diagnostic = {}) {
  if(errorCode==='result_agent_result_incomplete')return incompleteResultFailure(result,errorCode);
  const outputs = requestedOutputs(args);
  if (outputs.length !== 1 || outputs[0] !== 'analysis') return null;
  // A failed analysis has no approved business presentation. Projecting only
  // the first rows/columns can hide rule distinctions and create apparent
  // duplicates, so failures expose status/context rather than row previews.
  const rows = Array.isArray(result.rows) ? result.rows : Array.isArray(result.data) ? result.data : [];
  const reason = errorCode.includes('chunk_') ? '分块分析尚未全部完成，本次未生成完整业务分析。'
    : errorCode === 'result_agent_token_budget_unavailable' ? '暂时无法核验模型输入容量，分析尚未开始。'
    : (errorCode === 'result_agent_context_budget_exceeded' || diagnostic.providerErrorCategory === 'context_length')
      ? '结果证据超过模型单次上下文容量，尚未生成分析。'
      : '结果模型未能完成分析。';
  const markdown = [
    '# 分析暂未完成',
    `数据查询已成功，返回 ${rows.length} 行记录。${reason}`,
    '本次没有可用的业务分析。',
    `诊断编号：${safeDiagnosticCode(errorCode, 'result_agent_failed')}`,
    ...deterministicContextLines(result),
  ].join('\n\n');
  if (Buffer.byteLength(markdown) > 16 * 1024) return null;
  return { markdown, files: [] };
}

function safeDiagnosticText(value, fallback, max = 500) {
  return typeof value === 'string' && value.trim() && value.length <= max
    ? value.trim() : fallback;
}

function safeDiagnosticCode(value, fallback) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value)
    ? value : fallback;
}

function deterministicDlcFailure(result, args) {
  if (!result || result.status === 'success'
    || (result.datasource !== 'dlc' && args.datasource !== 'dlc')) return null;
  const errorCode = safeDiagnosticCode(result.error_code, 'dlc_query_failed');
  const failureStage = safeDiagnosticCode(result.failure_stage, 'dlc_task_execution');
  const failureAction = safeDiagnosticCode(result.failure_action, null);
  const diagnosticCase = result.diagnostic_case == null
    ? null : safeDiagnosticCode(result.diagnostic_case, null);
  const queryId = safeDiagnosticCode(result.query_id, null);
  const planId = safeDiagnosticCode(args.query_plan_id, null);
  const diagnosis = safeDiagnosticText(
    result.diagnostic_summary,
    `DLC 查询失败（${errorCode}）`,
  );
  const suggestedAction = safeDiagnosticText(
    result.suggested_action,
    '请维护方根据安全错误码和查询标识检查 DLC 审计后再处理',
  );
  const details = [
    ['失败阶段', failureStage],
    ...(failureAction ? [['失败动作', failureAction]] : []),
    ['安全错误码', errorCode],
    ['可重试', result.retryable === true ? '是；确认上游状态后再重试' : '否；先完成排障'],
    ...(diagnosticCase ? [['WeData 排障案例', diagnosticCase]] : []),
    ...(planId ? [['查询计划', planId]] : []),
    ...(queryId ? [['DLC Query ID', queryId]] : []),
  ];
  return {
    markdown: [
      '# DLC 查询失败',
      '',
      '## 排查结论',
      '',
      diagnosis,
      '',
      '## 故障信息',
      '',
      '| 项目 | 内容 |',
      '| --- | --- |',
      ...details.map(([label, value]) => `| ${markdownCell(label)} | ${markdownCell(value)} |`),
      '',
      '## 建议处理',
      '',
      suggestedAction,
      '',
      '> 排障基于 WeData Skill 的受控 DLC 调用链路和案例规则；未向模型或消息暴露凭证、原始响应体及账号敏感信息。',
    ].join('\n'),
    files: [],
  };
}

function incompleteResultFailure(result, errorCode) {
  const cut=result.truncated===true||result.truncation_uncertain===true||result.user_limit_reached===true;
  const limit=Number.isSafeInteger(result.effective_limit)&&result.effective_limit>0?`（当前查询行数边界${result.effective_limit}）`:'';
  return {markdown:[
    '# 查询结果不完整',
    cut?`返回结果已截断或达到查询行数边界${limit}，尚未送入结果模型。`:'返回结果未通过预期行数或对象覆盖核对，尚未送入结果模型。',
    '本次没有可用的完整业务分析。保留的结果仍是当前已返回的记录，压缩或再次分析不能补回未返回的明细。',
    '核实数据库/服务上限及完整性条件后，需要沿用已确认的业务范围重新校验并执行新计划；不要复用旧计划或把残缺缓存当作完整结果。',
    `诊断编号：${errorCode}`,
  ].join('\n\n'),files:[]};
}

function deterministicResultAgentFailure(result, args, errorCode) {
  if(errorCode==='result_agent_result_incomplete')return incompleteResultFailure(result,errorCode);
  const queryId = safeDiagnosticCode(result?.query_id, null);
  const planId = safeDiagnosticCode(args.query_plan_id, null);
  const action = resultAgentAuditAction(errorCode);
  const details = [
    ['失败阶段', 'result_agent'],
    ['失败动作', action],
    ['安全错误码', errorCode],
    ...(planId ? [['查询计划', planId]] : []),
    ...(queryId ? [['Query ID', queryId]] : []),
  ];
  return {
    markdown: [
      '# 查询结果处理失败',
      '',
      '数据查询已经完成，但内网结果模型未能生成用户要求的最终输出，因此本次没有展示查询数据。',
      '',
      '| 项目 | 内容 |',
      '| --- | --- |',
      ...details.map(([label, value]) => `| ${markdownCell(label)} | ${markdownCell(value)} |`),
      '',
      '请模型网关/结果代理维护方按安全错误码和查询标识排查；确认模型服务恢复后，再由真人请求重新生成计划。',
    ].join('\n'),
    files: [],
  };
}

function storableQueryResult(result) {
  return {
    status: 'success',
    datasource: typeof result.datasource === 'string' ? result.datasource : 'tchouse-c',
    columns: Array.isArray(result.columns) ? result.columns : [],
    rows: Array.isArray(result.rows) ? result.rows : Array.isArray(result.data) ? result.data : [],
    row_count: Number.isSafeInteger(result.row_count) ? result.row_count : 0,
    rows_before_limit_at_least: Number.isSafeInteger(result.rows_before_limit_at_least)
      ? result.rows_before_limit_at_least
      : null,
    effective_limit: Number.isSafeInteger(result.effective_limit) ? result.effective_limit : null,
    truncated: result.truncated === true,
    truncation_uncertain: result.truncation_uncertain === true,
    user_limit_reached: result.user_limit_reached === true,
    user_limit_notice: typeof result.user_limit_notice === 'string' ? result.user_limit_notice : null,
    limit_notice: typeof result.limit_notice === 'string' ? result.limit_notice : null,
    limit_injected: result.limit_injected === true,
    limit_capped: result.limit_capped === true,
    quality_warnings: Array.isArray(result.quality_warnings) ? result.quality_warnings : [],
    result_context: result.result_context,
  };
}

function storedPayload(args, result) {
  return {
    query: {
      sql: args.sql,
      datasource: typeof args.datasource === 'string' ? args.datasource : 'tchouse-c',
      ...(args.result_requirements ? {result_requirements:normalizeResultRequirements(args.result_requirements)} : {}),
    },
    result: result ? storableQueryResult(result) : null,
  };
}

function fixedFollowupResult(code) {
  return {
    status: code,
    error_code: code,
    message: code,
  };
}

async function deliverQueryResult(caller, args, runtimeConfig) {
  const deliveryStartedAt = Date.now();
  let identity;
  let store;
  let reservedVersion;
  let reservedGeneration;
  let previousRevision;
  const reservedRevision = () => ({ version: reservedVersion, generationId: reservedGeneration });
  if (isTrustedHumanOrSchedule(caller)) {
    try {
      identity = activeResultIdentity(caller);
      store = resultStoreFor(caller);
      const previous = store.read(identity, Date.now(), true);
      if (previous.status === 'active') previousRevision = {
        version: previous.record.version, generationId: previous.record.generationId,
      };
      // Reserve a monotonically increasing generation before any asynchronous
      // work. A slower earlier query may finish later, but it cannot overwrite
      // or deliver after a newer first-turn query has superseded it.
      const reservation = store.put(identity, { state: 'pending' });
      reservedVersion = reservation.version;
      reservedGeneration = reservation.generationId;
    } catch {
      // A missing binding is not permission to execute an unbound query or
      // clear other callers' active results.
      if (store && identity && previousRevision) {
        try { store.clearIfVersion(identity, previousRevision); } catch { /* no unbound query follows */ }
      }
      return { error: fixedFollowupResult('result_binding_unavailable') };
    }
  }
  try { normalizeResultRequirements(args.result_requirements); } catch {
    if(store && Number.isSafeInteger(reservedVersion)) store.clearIfVersion(identity,reservedRevision());
    return {error:fixedFollowupResult('result_agent_invalid_result_requirements')};
  }
  const preparationDeadline = deliveryStartedAt + DELIVERY_BUDGET_MS - DIRECT_DELIVERY_RESERVE_MS;
  const capacityPreparation = startResultPreparation(() => prepareModelCapacity({ runtimeConfig,
    deadlineMs: preparationDeadline,
    onTestExceptionUsed: hostname => resultStoreFor().auditModelEndpointException(hostname),
  }), { deadlineMs: preparationDeadline });
  let result;
  try {
    result = await callDataMcpService('run', caller, args, runtimeConfig);
  } catch (error) {
    if (store && Number.isSafeInteger(reservedVersion)) {
      store.clearIfVersion(identity, reservedRevision());
    }
    throw error;
  }
  if (result?.status !== 'success') {
    const failure = modelEgressContext.getStore()?.protected
      ? { markdown: userFailureMarkdown(result) } : deterministicDlcFailure(result, args);
    if (!failure) {
      if (store && Number.isSafeInteger(reservedVersion)) {
        store.clearIfVersion(identity, reservedRevision());
      }
      return { error: isolatedDeliveryFailure() };
    }
    return {
      delivery: {
        schemaVersion: 1,
        deliveryId: `data-result-error-${randomUUID()}`,
        markdown: failure.markdown,
        responseKind: 'final',
      },
      ...(store && Number.isSafeInteger(reservedVersion)
        ? {
            resultGuard: {
              store,
              identity,
              version: reservedVersion,
              generationId: reservedGeneration,
              clearAfterDelivery: true,
            },
          }
        : {}),
    };
  }
  const cachePayload = storedPayload(args, result);
  const cachePreparation = store ? startResultPreparation(() => store.preparePayload(cachePayload),
    { deadlineMs: preparationDeadline }) : undefined;
  let authored; let analysisOutcome; let externalUnresolved = false;
  try {
    const toolPolicy = store && identity ? resultExternalToolPolicy(store, identity, reservedRevision()) : undefined;
    const modelCapacity = await capacityPreparation.finish();
    authored = await runResultAgent(
      result,
      args,
      runtimeConfig,
      DELIVERY_BUDGET_MS - DIRECT_DELIVERY_RESERVE_MS - (Date.now() - deliveryStartedAt),
      modelCapacity,
      toolPolicy,
    );
    externalUnresolved = toolPolicy?.complete() === true;
  } catch (error) {
    const errorCode = resultAgentAuditStatus(error);
    if (store && identity) {
      try {
        store.audit(
          identity,
          caller.turnId || 'initial',
          args.question || '',
          null,
          errorCode,
          Date.now(),
          {
            ...resultAgentAuditDetail(error?.resultAgentAudit, result),
            action: resultAgentAuditAction(errorCode),
            errorCode,
          },
        );
      } catch { /* best-effort non-sensitive audit */ }
    }
    authored = modelEgressContext.getStore()?.protected
      ? { markdown: userFailureMarkdown({ error_code: errorCode, stage: 'result_processing' }), files: [] }
      : deterministicAnalysisFallback(result, args, errorCode, error?.resultAgentAudit)
        || deterministicResultAgentFailure(result, args, errorCode);
    analysisOutcome = analysisOutcomeFor(error?.resultAgentAudit,errorCode);
  }
  let committedVersion;
  const authoredAudit = authored.audit;
  if (authoredAudit) analysisOutcome = analysisOutcomeFor(authoredAudit,
    externalUnresolved ? 'result_agent_external_tool_outcome_unknown' : undefined);
  delete authored.audit;
  if (store && Number.isSafeInteger(reservedVersion)) {
    try {
      const preparedPayload = await cachePreparation.finish();
      committedVersion = store.replaceIfVersion(
        identity,
        reservedRevision(),
        cachePayload,
        Date.now(),
        preparedPayload,
      ).version;
      analysisOutcome={...analysisOutcome,storage:{status:'available',can_continue:true}};
      if (authoredAudit) {
        try {
          store.audit(
            identity,
            caller.turnId || 'initial',
            args.question || '',
            committedVersion,
            'result_agent_succeeded',
            Date.now(),
            resultAgentAuditDetail(authoredAudit, result),
          );
        } catch { /* best-effort non-sensitive audit */ }
      }
    } catch (error) {
      if (error?.message === 'result_store_version_changed') {
        for (const file of authored.files || []) discardStagedOutboundArtifact(file.path);
        try {
          store.audit(
            identity,
            caller.turnId || 'initial',
            args.question || '',
            reservedVersion,
            'result_superseded',
          );
        } catch { /* best-effort non-sensitive audit */ }
        return { error: fixedFollowupResult('result_superseded') };
      }
      // Keep the already-reserved small record as a metadata anchor. No rows
      // are saved, but generation-scoped delivery receipts remain queryable.
      try {store.assertMetadataVersion(identity,reservedRevision());}
      catch {for(const file of authored.files||[])discardStagedOutboundArtifact(file.path);return {error:fixedFollowupResult('result_superseded')};}
      committedVersion=reservedVersion;
      const code=storageFailureCode(error);
      analysisOutcome={...analysisOutcome,storage:{status:'unavailable',can_continue:false,error_code:code}};
      appendQuantitativeStorageNotice(authored);
      try { store.audit(identity, caller.turnId || 'initial', args.question || '', reservedVersion, 'storage_failed',Date.now(),{errorCode:code,...error?.storageAudit}); }
      catch { /* best-effort non-sensitive audit; delivery receipt still attempted */ }
    }
  }
  return {
    delivery: {
      schemaVersion: 1,
      deliveryId: `data-result-${randomUUID()}`,
      analysisOutcome,
      markdown: authored.markdown,
      ...(authored.files.length ? { files: authored.files } : {}),
      responseKind: 'final',
    },
    ...(authored.quantitativeSeal ? { quantitativeSeal: authored.quantitativeSeal } : {}),
    ...(committedVersion ? { resultGuard: { store, identity, version: committedVersion, generationId: reservedGeneration } } : {}),
  };
}

async function continueQueryResult(caller, args, runtimeConfig) {
  let identity;
  let store;
  try {
    identity = activeResultIdentity(caller);
    store = resultStoreFor(caller);
  } catch {
    return { error: fixedFollowupResult('identity_rejected') };
  }
  const question = typeof args.question === 'string' ? args.question.trim() : '';
  if (!question || question.length > 4000 || !caller.turnId) {
    return { error: fixedFollowupResult('invalid_followup_request') };
  }
  const active = store.read(identity);
  if (active.status !== 'active') {
    store.audit(identity, caller.turnId, question, null, active.status);
    return { error: fixedFollowupResult(active.status) };
  }
  if(!active.record.payload?.result)return {error:fixedFollowupResult('followup_result_unavailable')};
  const outputScopes = [...new Set(requestedOutputs(args))];
  if (!outputScopes.length || outputScopes.some(output => !['analysis', 'chart', 'excel', 'pdf', 'document'].includes(output))) {
    return { error: fixedFollowupResult('invalid_followup_request') };
  }
  if (!store.reserveTurn(identity, caller.turnId, Date.now(), outputScopes)) {
    store.audit(identity, caller.turnId, question, active.record.version, 'rate_limited');
    return { error: {
      ...fixedFollowupResult('rate_limited'),
      reason: 'followup_output_already_reserved',
      task_accepted: false,
      message: 'A requested output category is already reserved for this trusted turn. This attempt did not start processing. Check the existing task status; do not automatically retry, invent a turn, or change output categories to bypass the guard. No timed retry is promised.',
    } };
  }
  const expectedVersion = active.record.version;
  const expectedRevision = { version: expectedVersion, generationId: active.record.generationId };
  const payload = active.record.payload;
  let authored;
  try {
    if (!payload.result) throw new Error('followup_result_unavailable');
    store.audit(identity, caller.turnId, question, expectedVersion, 'result_processing_started', Date.now(), {
      generationId: expectedRevision.generationId,
    });
    const toolPolicy = resultExternalToolPolicy(store, identity, expectedRevision, { recover: true });
    authored = await runResultAgent(payload.result, {
      ...args,
      result_requirements:payload.query?.result_requirements,
      question,
    }, runtimeConfig, undefined, undefined, toolPolicy);
    const externalUnresolved = toolPolicy.complete();
    store.audit(
      identity,
      caller.turnId,
      question,
      expectedVersion,
      'result_agent_succeeded',
      Date.now(),
      resultAgentAuditDetail(authored.audit, payload.result),
    );
    const completedOutcome={...analysisOutcomeFor(authored.audit,
      externalUnresolved ? 'result_agent_external_tool_outcome_unknown' : undefined),
      storage: { status: 'available', can_continue: true }};
    delete authored.audit;
    store.assertMetadataVersion(identity, expectedRevision);
    store.touch(identity, expectedRevision);
    store.audit(identity, caller.turnId, question, expectedVersion, 'delivery_requested', Date.now(), {
      generationId: expectedRevision.generationId,
    });
    return {
      delivery: {
        schemaVersion: 1,
        deliveryId: `data-followup-${randomUUID()}`,
        analysisOutcome: completedOutcome,
        markdown: authored.markdown,
        ...(authored.files.length ? { files: authored.files } : {}),
        responseKind: 'final',
      },
      ...(authored.quantitativeSeal ? { quantitativeSeal: authored.quantitativeSeal } : {}),
      resultGuard: { store, identity, ...expectedRevision },
    };
  } catch (error) {
    // Ownership transfers only on return to sendPreparedDirectReply. Until
    // then a failed CAS, touch or audit must discard every authored snapshot.
    for (const file of authored?.files || []) discardStagedOutboundArtifact(file.path);
    if (error?.message === 'result_store_version_changed') {
      try { store.audit(identity, caller.turnId, question, expectedVersion, 'result_superseded'); }
      catch { /* preserve the safe result even if the audit writer failed */ }
      return { error: fixedFollowupResult('result_superseded') };
    }
    const errorCode = resultAgentAuditStatus(error);
    try { store.audit(identity, caller.turnId, question, expectedVersion, 'result_processing_failed', Date.now(), {
      ...resultAgentAuditDetail(error?.resultAgentAudit, payload.result),
      action: resultAgentAuditAction(errorCode),
      errorCode,
      generationId: expectedRevision.generationId,
      processingFailure: followupProcessingFailure(errorCode),
    }); } catch { /* preserve the safe failure when audit storage is unavailable */ }
    return { error: followupProcessingFailure(errorCode) };
  }
}

function isolatedDeliveryFailure() {
  return {
    status: 'error',
    error_code: 'isolated_data_operation_failed',
    message: '数据操作失败；为保护业务数据，未向调用模型返回上游响应详情',
  };
}

function directReplyFailure(error) {
  const code = error instanceof DirectReplyError ? error.code : 'direct_reply_failed';
  const receipt = error instanceof DirectReplyError ? error.receipt : {};
  return {
    status: 'error',
    error_code: code,
    message: code,
    delivered: false,
    textBytes: Number.isSafeInteger(receipt.textBytes) ? receipt.textBytes : 0,
    attachmentCount: Number.isSafeInteger(receipt.attachmentCount) ? receipt.attachmentCount : 0,
    truncated: receipt.truncated === true,
  };
}

function protectedFailureDelivery(caller, failure) {
  return prepareHostResultDelivery(caller, {
    schemaVersion: 1,
    deliveryId: `data-result-error-${randomUUID()}`,
    markdown: userFailureMarkdown(failure),
    responseKind: 'final',
  }, nonBlankProcessEnv('BOTMUX_PLUGIN_HOME'));
}

async function sendPreparedDirectReply(caller, prepared) {
  if (prepared.error) return modelEgressContext.getStore()?.protected
    ? protectedFailureDelivery(caller, prepared.error) : prepared.error;
  const paths = Array.isArray(prepared.delivery?.files)
    ? prepared.delivery.files.map(file => file?.path).filter(Boolean)
    : [];
  for (const path of paths) stagedOutboundArtifacts.add(path);
  const guard = prepared.resultGuard;
  const queueKey = guard?.store && guard?.identity
    ? guard.store.binding(guard.identity).bindingKey
    : null;
  const previous = queueKey ? directDeliveryQueues.get(queueKey) || Promise.resolve() : Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    let delivered = false;
    const observeReceipt = receipt => {
      if (guard) guard.store.audit(guard.identity, caller.turnId, '', guard.version,
        'delivery_receipt', Date.now(), { generationId: guard.generationId, analysisOutcome: prepared.delivery.analysisOutcome, deliveryReceipt: { deliveryId: prepared.delivery.deliveryId, ...receipt } });
    };
    try {
      if (guard) guard.store.assertMetadataVersion(guard.identity, guard);
      if (prepared.quantitativeSeal) assertQuantitativeSeal({ ...prepared.delivery, files: prepared.delivery.files || [], quantitativeSeal: prepared.quantitativeSeal });
      observeReceipt({ status: 'pending' });
      const responseKind = guard && !guard.store.reserveTurn(guard.identity, caller.turnId, Date.now(), ['delivery_primary'])
        ? 'auxiliary' : 'final';
      if (useProtectedHostDelivery(caller, nonBlankProcessEnv('DATA_MCP_RESULT_DELIVERY_READ_POLICY'))) {
        const envelope = prepareHostResultDelivery(caller, { ...prepared.delivery, responseKind },
          nonBlankProcessEnv('BOTMUX_PLUGIN_HOME'));
        // Custody transfer is not a provider success. The host is authoritative;
        // pending metadata directs later status queries to its trusted tool.
        observeReceipt({ status: 'pending', authority: 'host' });
        return envelope;
      }
      const receipt = await deliverDirectLarkReply(
        caller,
        { ...prepared.delivery, responseKind },
        nonBlankProcessEnv('BOTMUX_PLUGIN_HOME'),
      );
      delivered = receipt.delivered === true;
      // A provider success remains success if recording metadata fails. Never
      // turn it into a retryable transport failure and duplicate the result.
      try { observeReceipt({ ...receipt, status: delivered ? 'delivered' : 'unknown' }); } catch { /* receipt query remains pending */ }
      return {
        status: 'delivered', ...receipt,
        sessionId: process.env.BOTMUX_SESSION_ID,
        turnId: caller.turnId,
        next_action: 'complete_without_resending; do_not_read_result_via_history_or_quoted',
      };
    } catch (error) {
      if (error?.message === 'result_store_version_changed') {
        return fixedFollowupResult('result_superseded');
      }
      // The operation has terminated, but a provider may have accepted part
      // of it. Unknown is deliberately not an invitation to retry.
      try { observeReceipt({ ...(error instanceof DirectReplyError ? error.receipt : {}), status: 'unknown' }); }
      catch { /* preserve the last conservative observation if audit fails */ }
      return directReplyFailure(error);
    } finally {
      if (delivered && guard?.clearAfterDelivery) {
        guard.store.clearIfVersion(guard.identity, guard);
      }
      for (const path of paths) {
        if (delivered) discardStagedOutboundArtifact(path);
        else stagedOutboundArtifacts.delete(path); // Retain private artifacts until the bounded stale-file cleanup.
      }
    }
  });
  if (queueKey) {
    directDeliveryQueues.set(queueKey, operation);
    operation.finally(() => {
      if (directDeliveryQueues.get(queueKey) === operation) directDeliveryQueues.delete(queueKey);
    });
  }
  return operation;
}

async function callDataMcpService(kind, caller, args, runtimeConfig) {
  if (!caller.requestUserUnionId) {
    return {
      status: 'validation_error',
      message: '缺少 Botmux Gateway 注入的 requestUserUnionId，拒绝执行数据查询',
      issues: [{
        code: 'missing_trusted_union_id',
        severity: 'error',
        message: 'Data MCP 查询必须绑定宿主侧可信 union_id，不能回退到模型或用户自报身份',
        suggested_action: '请确认当前 Botmux runtime 已启用 MCP Gateway 可信身份注入，并从真实飞书用户消息触发',
      }],
      permission_scope: 'user_identity',
    };
  }

  if (kind === 'refreshSnapshot' || kind === 'defaultRoleBaseline') {
    if (
      caller.callerSource !== 'schedule_creator'
      || !caller.taskId
      || !caller.requestUserOpenId
      || !caller.requestLarkAppId
    ) {
      return {
        status: 'validation_error',
        result_class: 'policy_error',
        message: `${kind === 'refreshSnapshot' ? '元数据快照刷新' : '默认角色全量巡检'}只允许带 task/app 绑定的 schedule_creator 任务触发`,
        issues: [{
          code: kind === 'refreshSnapshot'
            ? 'metadata_snapshot_schedule_identity_required'
            : 'access_audit_schedule_required',
          severity: 'error',
          message: '刷新身份必须由宿主注入 schedule_creator、task_id、app_id 与 owner open_id/union_id',
          suggested_action: '请由任务创建者通过目标 Bot 的飞书原生 /schedule 创建固定刷新任务',
        }],
        permission_scope: kind === 'refreshSnapshot'
          ? 'metadata_snapshot_refresh'
          : 'ck_access_consistency_audit',
        audit_context: auditContext(caller),
      };
    }
  } else if (kind !== 'validate' && kind !== 'searchSnapshot') {
    const policyIssue = callerPolicyIssue(caller);
    if (policyIssue) return policyIssue;
  }

  if (kind === 'searchSnapshot') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return {
        status: 'validation_error',
        error_code: 'metadata_snapshot_query_required',
        message: '元数据检索 query 不能为空',
        permission_scope: 'metadata_snapshot',
      };
    }
    if (
      args.limit !== undefined
      && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 50)
    ) {
      return {
        status: 'validation_error',
        error_code: 'metadata_snapshot_limit_invalid',
        message: '元数据检索 limit 必须是 1 到 50 的整数',
        permission_scope: 'metadata_snapshot',
      };
    }
    if (args.priority !== undefined && typeof args.priority !== 'string') {
      return {
        status: 'validation_error',
        error_code: 'metadata_snapshot_priority_invalid',
        message: '元数据检索 priority 必须是字符串',
        permission_scope: 'metadata_snapshot',
      };
    }
    const payload = { query };
    if (args.limit !== undefined) payload.limit = args.limit;
    if (typeof args.priority === 'string' && args.priority.trim()) {
      payload.priority = args.priority.trim();
    }
    return callSnapshotService(kind, caller, payload, runtimeConfig);
  }

  if (kind === 'searchDlcTables') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const limit = args.limit === undefined ? 5 : args.limit;
    if (!query || query.length > 500 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
      return {
        status: 'validation_error',
        result_class: 'policy_error',
        error_code: 'dlc_table_search_input_invalid',
        message: 'DLC 表检索 query 不能为空且不超过 500 字符，limit 必须为 1 到 20 的整数',
      };
    }
    return callSnapshotService(kind, caller, {
      ...trustedCallerPayload(caller), query, limit,
    }, runtimeConfig);
  }

  if (kind === 'refreshSnapshot') {
    const payload = trustedCallerPayload(caller);
    return callSnapshotService(kind, caller, payload, runtimeConfig);
  }

  if (kind === 'defaultRoleBaseline') {
    return callSnapshotService(kind, caller, trustedCallerPayload(caller), runtimeConfig);
  }

  if (kind === 'subjectsByTable') {
    if (!caller.turnId) {
      return {
        status: 'validation_error', result_class: 'policy_error', verdict: 'inconclusive',
        error_code: 'access_inspection_turn_required',
        message: '权限反查必须绑定宿主注入的真实 turn_id',
      };
    }
    const targetTables = Array.isArray(args.target_tables)
      ? args.target_tables.filter(value => typeof value === 'string').map(value => value.trim())
      : [];
    if (!targetTables.length || targetTables.length > 50) {
      return {
        status: 'validation_error', result_class: 'policy_error', verdict: 'inconclusive',
        error_code: 'invalid_access_inspection_scope',
        message: '必须显式提供 1 到 50 个目标 database.table，不接受空范围或全量通配',
      };
    }
    return callSnapshotService(kind, caller, {
      ...trustedCallerPayload(caller), target_tables: targetTables,
    }, runtimeConfig);
  }

  if (kind === 'resourcesBySubject') {
    if (!caller.turnId) {
      return {
        status: 'validation_error', result_class: 'policy_error', verdict: 'inconclusive',
        error_code: 'access_inspection_turn_required',
        message: '权限反查必须绑定宿主注入的真实 turn_id',
      };
    }
    const targetAccounts = Array.isArray(args.target_accounts)
      ? args.target_accounts.filter(value => typeof value === 'string').map(value => value.trim())
      : [];
    const targetRoles = Array.isArray(args.target_roles)
      ? args.target_roles.filter(value => typeof value === 'string').map(value => value.trim())
      : [];
    if (!targetAccounts.length && !targetRoles.length) {
      return {
        status: 'validation_error', result_class: 'policy_error', verdict: 'inconclusive',
        error_code: 'invalid_access_inspection_scope',
        message: '必须显式提供目标账号或角色，不接受空范围或全量枚举',
      };
    }
    if (targetAccounts.length + targetRoles.length > 100) {
      return {
        status: 'validation_error', result_class: 'policy_error', verdict: 'inconclusive',
        error_code: 'invalid_access_inspection_scope', message: '单次最多检查 100 个账号与角色',
      };
    }
    return callSnapshotService(kind, caller, {
      ...trustedCallerPayload(caller),
      target_accounts: targetAccounts,
      target_roles: targetRoles,
    }, runtimeConfig);
  }

  const sql = typeof args.sql === 'string' ? args.sql : '';
  if (!sql.trim()) {
    return {
      status: 'validation_error',
      message: '缺少必填参数 sql',
      issues: [{
        code: 'missing_sql',
        severity: 'error',
        message: 'validate_sql_for_user / run_query_for_user 只接收显式 SQL，不在插件侧生成 SQL',
      }],
    };
  }

  const executionContext = trustedQueryPlanContext();
  if (!executionContext) {
    return {
      status: 'validation_error',
      result_class: 'policy_error',
      message: '缺少 BotMux 查询计划执行上下文，拒绝签发或消费查询计划',
      issues: [{
        code: 'query_plan_session_required',
        severity: 'error',
        message: 'Data MCP 查询计划必须绑定宿主进程注入的 BOTMUX_SESSION_ID 或 BOTMUX_EXECUTION_ID',
      }],
      permission_scope: 'query_plan',
    };
  }

  const enabledDatasources = enabledDatasourceIds();
  const datasource = typeof args.datasource === 'string' && args.datasource.trim()
    ? args.datasource.trim()
    : enabledDatasources[0];
  if (!enabledDatasources.includes(datasource)) {
    return {
      status: 'validation_error',
      result_class: 'policy_error',
      message: `当前公开查询入口未启用数据源：${datasource}`,
      issues: [{
        code: 'unsupported_datasource',
        severity: 'error',
        message: `validate/run/deliver 仅允许已配置数据源：${enabledDatasources.join(', ')}`,
      }],
      permission_scope: 'datasource',
    };
  }
  const executionMode = kind === 'validate'
    ? (typeof args.execution_mode === 'string' ? args.execution_mode : 'single')
    : undefined;
  if (kind === 'validate' && !['single', 'compare'].includes(executionMode)) {
    return {
      status: 'validation_error',
      result_class: 'policy_error',
      message: 'execution_mode 仅支持 single 或 compare',
      issues: [{ code: 'query_plan_execution_mode_invalid', severity: 'error' }],
      permission_scope: 'query_plan',
    };
  }
  if (kind !== 'validate' && (typeof args.query_plan_id !== 'string' || !args.query_plan_id.trim())) {
    return {
      status: 'validation_error',
      message: '缺少必填参数 query_plan_id，请先调用 validate_sql_for_user',
      issues: [{
        code: 'query_plan_required',
        severity: 'error',
        message: 'run 必须携带 validate_sql_for_user 返回的 query_plan_id',
        suggested_action: '先调用 validate_sql_for_user 获取 query_plan_id，再执行查询',
      }],
      permission_scope: 'query_plan',
    };
  }
  const payload = {
    request_user_union_id: caller.requestUserUnionId,
    ...(caller.requestUserOpenId ? { request_user_open_id: caller.requestUserOpenId } : {}),
    ...(caller.requestLarkAppId ? { request_lark_app_id: caller.requestLarkAppId } : {}),
    caller_source: caller.callerSource ?? null,
    caller_sender_type: caller.senderType ?? 'unknown_legacy',
    // Keep the downstream field name for compatibility. The value is either a
    // real session id or the host-owned execution id used by a sessionless run.
    caller_session_id: executionContext.id,
    caller_task_id: caller.taskId ?? null,
    caller_turn_id: caller.turnId ?? null,
    caller_captured_at: caller.capturedAt ?? null,
    sql,
    datasource,
    ...(kind === 'validate' ? {
      execution_mode: executionMode,
    } : {}),
    ...(kind === 'validate' && typeof args.repair_chain_id === 'string' && args.repair_chain_id.trim()
      ? { repair_chain_id: args.repair_chain_id.trim() }
      : {}),
    ...(kind !== 'validate' ? { query_plan_id: args.query_plan_id.trim() } : {}),
    ...(kind === 'export' && args.filename !== undefined ? { filename: args.filename } : {}),
    ...(kind === 'export' && args.expected_source_version !== undefined ? { expected_source_version: args.expected_source_version } : {}),
  };
  let response;
  try {
    const explicit = explicitServiceEndpoint(kind, runtimeConfig);
    const socketPath = serviceSocketPath(runtimeConfig);
    response = explicit || !socketPath
      ? await postJsonOverUrl(explicit || serviceEndpoint(kind, runtimeConfig), payload, runtimeConfig)
      : await postJsonOverUnixSocket(socketPath, servicePath(kind), payload, runtimeConfig);
  } catch (err) {
    if (kind === 'run' && modelEgressContext.getStore()?.protected
      && err?.message === 'data_mcp_service_transport_timeout') {
      return { status: 'error', error_code: 'query_timeout', message: 'Data MCP 服务响应超时' };
    }
    return {
      status: 'error',
      result_class: 'inconclusive',
      error_code: 'data_mcp_service_unreachable',
      message: 'Data MCP 服务不可达',
      suggested_action: '请确认 Python Data MCP API 已在本机启动，或联系服务维护方检查 endpoint 配置',
    };
  }

  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw_response: text };
  }

  if (!response.ok) {
    return {
      status: 'error',
      result_class: 'inconclusive',
      error_code: 'data_mcp_service_error',
      message: `Data MCP 服务返回 HTTP ${response.status}`,
      detail: redactHttpErrorDetail(kind, caller),
    };
  }
  if (kind === 'validate') {
    return isTrustedHumanOrSchedule(caller)
      ? (modelEgressContext.getStore()?.protected && body?.status !== 'success'
        ? validationFailureReceipt(body) : sanitizeValidationResult(body, args.sql, dataMcpModelMode() === 'single'))
      : redactSchemaDetailsForUntrustedCaller(body, caller);
  }
  return body;
}

function trustedCallerPayload(caller) {
  return {
    request_user_union_id: caller.requestUserUnionId,
    ...(caller.requestUserOpenId ? { request_user_open_id: caller.requestUserOpenId } : {}),
    ...(caller.requestLarkAppId ? { request_lark_app_id: caller.requestLarkAppId } : {}),
    caller_source: caller.callerSource ?? null,
    caller_sender_type: caller.senderType ?? 'unknown_legacy',
    caller_session_id: nonBlankProcessEnv('BOTMUX_SESSION_ID') ?? null,
    caller_task_id: caller.taskId ?? null,
    caller_turn_id: caller.turnId ?? null,
    caller_captured_at: caller.capturedAt ?? null,
  };
}

async function callSnapshotService(kind, caller, payload, runtimeConfig) {
  const isAudit = [
    'defaultRoleBaseline', 'subjectsByTable', 'resourcesBySubject',
  ].includes(kind);
  let response;
  try {
    // Metadata search is a shared signed catalog and must not follow the
    // caller's SQL execution profile. Audit/refresh endpoints still use the
    // caller-selected service boundary.
    const serviceConfig = kind === 'searchSnapshot' ? hostRuntimeConfig : runtimeConfig;
    const socketPath = serviceSocketPath(serviceConfig);
    response = socketPath
      ? await postJsonOverUnixSocket(socketPath, servicePath(kind), payload, serviceConfig)
      : await postJsonOverUrl(serviceEndpoint(kind, serviceConfig), payload, serviceConfig);
  } catch (err) {
    return {
      status: 'error',
      ...(isAudit ? { result_class: 'inconclusive', verdict: 'inconclusive' } : {}),
      error_code: isAudit ? 'access_audit_service_unreachable' : 'metadata_snapshot_service_unreachable',
      message: `Data MCP ${isAudit ? '审计' : '快照'}服务不可达`,
      suggested_action: `请维护方恢复同一 Unix socket 上的 Data MCP ${isAudit ? '审计' : '快照'}服务`,
    };
  }
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (!response.ok) {
    return {
      status: 'error',
      ...(isAudit ? { result_class: 'inconclusive', verdict: 'inconclusive' } : {}),
      error_code: isAudit ? 'access_audit_service_error' : 'metadata_snapshot_service_error',
      message: `Data MCP ${isAudit ? '审计' : '快照'}服务返回 HTTP ${response.status}`,
      permission_scope: isAudit ? 'ck_access_consistency_audit' : 'metadata_snapshot',
      audit_context: auditContext(caller),
    };
  }
  return kind === 'searchSnapshot' ? sanitizeMetadataSearchResult(body) : body;
}

async function handleToolCall(request) {
  const caller = trustedCallerFrom(request);
  if (!caller) {
    error(
      request.id,
      -32001,
      'trusted_identity_required',
      'Data MCP requires Botmux MCP Gateway host-injected botmuxTrustedCaller metadata.',
    );
    return;
  }

  let modelMode;
  try { modelMode = dataMcpModelMode(); }
  catch {
    ok(request.id, jsonTool({ status: 'error', error_code: 'data_mcp_model_mode_invalid', message: 'data_mcp_model_mode_invalid' }));
    return;
  }
  let runtimeConfig;
  try {
    runtimeConfig = runtimeConfigForCaller(caller);
  } catch {
    ok(request.id, jsonTool({
      status: 'error',
      error_code: 'test_profile_config_invalid',
      message: 'test_profile_config_invalid',
    }));
    return;
  }

  const name = request.params?.name;
  if (name === 'export_query_to_excel_file') {
    const args = argsFrom(request);
    const result = await prepareQueryExcelExport({ caller, args,
      sessionId: trustedQueryPlanContext()?.id,
      pluginHome: nonBlankProcessEnv('BOTMUX_PLUGIN_HOME'),
      exportRoot: runtimeConfig.value('DATA_MCP_EXPORT_OUTBOX_DIR'),
      protectedDelivery: modelEgressContext.getStore()?.protected === true,
      handoff: modelMode === 'single' ? 'agent' : 'host',
      agentAttachmentsRoot: runtimeConfig.value('DATA_MCP_EXPORT_AGENT_ATTACHMENTS_DIR'),
      execute: () => callDataMcpService('export', caller, args, runtimeConfig),
    });
    ok(request.id, result);
    return;
  }
  if (name === 'inspect_registered_resources_for_user') {
    if (modelMode !== 'dual' || Object.keys(argsFrom(request)).length) {
      ok(request.id, jsonTool({status:'unavailable',error_code:'invalid_resource_inspection_request'}));
      return;
    }
    try {
      const execute=privateToolForCurrentCall();
      if(typeof execute?.readOnly!=='function'){
        ok(request.id,jsonTool({status:'unavailable',error_code:'resource_inspection_channel_unavailable',unknown_preserved:true}));return;
      }
      const identity=activeResultIdentity(caller);
      ok(request.id,jsonTool(await inspectRegisteredResources({store:resultStoreFor(caller),identity,execute})));
    } catch { ok(request.id,jsonTool({status:'unavailable',error_code:'resource_inspection_unavailable',unknown_preserved:true})); }
    return;
  }
  if (name === 'get_query_delivery_status_for_user') {
    if (modelMode !== 'dual' || Object.keys(argsFrom(request)).length) {
      ok(request.id, jsonTool(fixedFollowupResult('invalid_delivery_status_request')));
      return;
    }
    try {
      const identity = activeResultIdentity(caller);
      const status = resultStoreFor(caller).deliveryStatus(identity);
      ok(request.id, jsonTool(status.status === 'host_status_required'
        ? { ...status, pluginId: nonBlankProcessEnv('BOTMUX_PLUGIN_ID') ?? 'data-mcp' }
        : status));
    } catch {
      ok(request.id, jsonTool(fixedFollowupResult('delivery_status_unavailable')));
    }
    return;
  }
  if (name === 'data_mcp_identity_probe') {
    ok(request.id, jsonTool({
      ok: true,
      trustedCaller: callerDiagnostic(caller),
      modelMode,
      privateToolChannelReady: typeof privateToolForCurrentCall() === 'function',
      privateResourceIdentity: privateToolForCurrentCall()?.resourceActor?.mode ?? null,
      pluginId: process.env.BOTMUX_PLUGIN_ID ?? null,
      sessionId: nonBlankProcessEnv('BOTMUX_SESSION_ID') ?? null,
      queryPlanContextSource: trustedQueryPlanContext()?.source ?? null,
    }));
    return;
  }

  if (name !== 'data_mcp_query_plan') {
    const bindingIssue = scheduleTurnBindingIssue(caller);
    if (bindingIssue) {
      ok(request.id, jsonTool(bindingIssue));
      return;
    }
  }

  if (name === 'data_mcp_query_plan') {
    ok(request.id, jsonTool({
      ok: true,
      trustedCaller: callerDiagnostic(caller),
      status: 'plan_only',
      modelMode,
      nextSteps: [
        'resolve trusted caller to enterprise email / data account on Data MCP service side',
        'look up metadata dictionary for candidate tables and metric definitions on Data MCP service side',
        'reconcile candidate tables, metric definition, business date, grain, units and coverage with the confirmed user plan; ask the user to resolve remaining ambiguity before SQL; a request to explain another table is not approval to switch tables or rerun',
        'generate read-only SQL only after scope is clear',
        modelMode === 'dual'
          ? 'call validate_sql_for_user, then deliver_query_result_for_user when validation succeeds; use continue_query_result_for_user for the bound result; do not resend delivered contents'
          : 'call validate_sql_for_user, then run_query_for_user when validation succeeds',
      ],
      request: argsFrom(request),
    }));
    return;
  }

  if (name === 'validate_sql_for_user') {
    ok(request.id, jsonTool(await callDataMcpService('validate', caller, argsFrom(request), runtimeConfig)));
    return;
  }

  if (name === 'run_query_for_user' && modelMode === 'single') {
    const configuredBytes = runtimeConfig.value('DATA_MCP_SINGLE_RESULT_MAX_BYTES');
    const maxBytes = configuredBytes === undefined ? 256 * 1024 : Number(configuredBytes);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      ok(request.id, jsonTool({status: 'error', error_code: 'single_model_result_byte_limit_invalid'}));
      return;
    }
    const result = jsonTool(await callDataMcpService('run', caller, argsFrom(request), runtimeConfig));
    if (Buffer.byteLength(result.content[0].text, 'utf8') > maxBytes) {
      ok(request.id, jsonTool({
        status: 'error',
        result_class: 'inconclusive',
        error_code: 'single_model_result_too_large',
        rows: [],
        row_count: 0,
        truncated: true,
        truncation_uncertain: false,
        retryable: false,
        message: '查询结果超过单模型输出字节容量，未返回任何数据行；请在 SQL 中汇总、缩小查询范围，或使用导出。不能据此计算全量总量或占比。',
      }));
      return;
    }
    ok(request.id, result);
    return;
  }

  if (name === 'run_query_for_user') {
    const policyIssue = callerPolicyIssue(caller);
    ok(request.id, jsonTool({
      ...(policyIssue ?? {
        status: 'validation_error',
        error_code: 'isolated_delivery_required',
        message: '业务结果必须留在内网投递链路，请改用 deliver_query_result_for_user',
      }),
    }));
    return;
  }

  if (name === 'deliver_query_result_for_user') {
    if (modelMode !== 'dual') {
      error(request.id, -32602, `unknown_tool:${String(name)}`);
      return;
    }
    const policyIssue = callerPolicyIssue(caller);
    if (policyIssue) {
      ok(request.id, jsonTool(policyIssue));
      return;
    }
    try { useProtectedHostDelivery(caller, nonBlankProcessEnv('DATA_MCP_RESULT_DELIVERY_READ_POLICY')); }
    catch (issue) { ok(request.id, jsonTool(directReplyFailure(issue))); return; }
    let prepared;
    try {
      prepared = await deliverQueryResult(caller, argsFrom(request), runtimeConfig);
    } catch {
      prepared = { error: isolatedDeliveryFailure() };
    }
    const result = await sendPreparedDirectReply(caller, prepared);
    ok(request.id, result?._meta?.botmuxHostDelivery ? result : jsonTool(result));
    return;
  }

  if (name === 'continue_query_result_for_user') {
    if (modelMode !== 'dual') {
      error(request.id, -32602, `unknown_tool:${String(name)}`);
      return;
    }
    const policyIssue = callerPolicyIssue(caller);
    if (policyIssue) {
      ok(request.id, jsonTool(policyIssue));
      return;
    }
    try { useProtectedHostDelivery(caller, nonBlankProcessEnv('DATA_MCP_RESULT_DELIVERY_READ_POLICY')); }
    catch (issue) { ok(request.id, jsonTool(directReplyFailure(issue))); return; }
    let prepared;
    try {
      prepared = await continueQueryResult(caller, argsFrom(request), runtimeConfig);
    } catch {
      prepared = { error: followupProcessingFailure('') };
    }
    const result = await sendPreparedDirectReply(caller, prepared);
    ok(request.id, result?._meta?.botmuxHostDelivery ? result : jsonTool(result));
    return;
  }

  if (name === 'refresh_metadata_snapshot') {
    ok(request.id, jsonTool(await callDataMcpService('refreshSnapshot', caller, argsFrom(request), runtimeConfig)));
    return;
  }

  if (name === 'search_metadata_snapshot') {
    ok(request.id, jsonTool(await callDataMcpService('searchSnapshot', caller, argsFrom(request), runtimeConfig)));
    return;
  }

  if (name === 'search_dlc_tables_for_user') {
    ok(request.id, jsonTool(await callDataMcpService('searchDlcTables', caller, argsFrom(request), runtimeConfig)));
    return;
  }

  if (name === 'inspect_ck_subjects_by_table') {
    ok(request.id, jsonTool(await callDataMcpService('subjectsByTable', caller, argsFrom(request), runtimeConfig)));
    return;
  }

  if (name === 'inspect_ck_resources_by_subject') {
    ok(request.id, jsonTool(await callDataMcpService('resourcesBySubject', caller, argsFrom(request), runtimeConfig)));
    return;
  }

  if (name === 'audit_ck_default_role_baseline') {
    ok(request.id, jsonTool(await callDataMcpService('defaultRoleBaseline', caller, argsFrom(request), runtimeConfig)));
    return;
  }

  error(request.id, -32602, `unknown_tool:${String(name)}`);
}

function toolSchemas() {
  const datasourceIds = enabledDatasourceIds();
  const defaultDatasource = defaultDatasourceId(datasourceIds);
  const confirmedScope = 'Resolve the user\'s source, metric definition, business date/timezone, grain, status, units and coverage before this call. If candidates still have materially different meanings, stop and ask the user to resolve them; search ranking, priority and successful SQL validation do not confirm business correctness. Reuse an already confirmed plan. Asking why another table was not used requests an explanation, not permission to switch source/date meaning and rerun. ';
  const tools = [
    {
      name: 'data_mcp_identity_probe',
      description: 'Return the Botmux Gateway trusted caller context visible to Data MCP.',
      inputSchema: { type: 'object', additionalProperties: false },
    },
    {
      name: 'data_mcp_query_plan',
      description: 'Build a safe Data MCP query plan without executing database access.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          table: { type: 'string' },
          metric: { type: 'string' },
          dateRange: { type: 'string' },
          region: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
    {
      name: 'validate_sql_for_user',
      description: confirmedScope + 'Validate explicit read-only SQL through the Data MCP service using Botmux trusted caller identity.',
      inputSchema: {
        type: 'object',
        properties: {
          sql: { type: 'string' },
          datasource: { type: 'string', enum: datasourceIds, default: defaultDatasource },
          execution_mode: { type: 'string', enum: ['single', 'compare'], default: 'single' },
          repair_chain_id: { type: 'string', description: 'Reuse only when correcting the same failed SQL attempt.' },
        },
        required: ['sql'],
        additionalProperties: false,
      },
    },
    {
      name: 'run_query_for_user',
      description: confirmedScope + 'Run explicit read-only SQL through the Data MCP service using Botmux trusted caller identity.',
      inputSchema: {
        type: 'object',
        properties: {
          sql: { type: 'string' },
          datasource: { type: 'string', enum: datasourceIds, default: defaultDatasource },
          query_plan_id: { type: 'string' },
        },
        required: ['sql', 'query_plan_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'export_query_to_excel_file',
      description: confirmedScope + 'Export approved SQL to Excel without returning data rows. Validate first and pass exact SQL and query_plan_id. In single mode, returns only status/path/filename/row_count/bytes for an agent-readable local file; send it to this conversation with botmux send --files <path>, report exact statistics, and do not claim sent before send succeeds. Trusted schedule_creator exports use the task creator identity and current task conversation. In dual mode, use existing trusted host delivery; its receipt has no statistics: say 行数见文件卡片. Files above 8MiB fail; narrow or split and validate each batch. Never automatically repeat unknown execution or send.',
      inputSchema: { type: 'object', properties: {
        sql: { type: 'string' }, datasource: { type: 'string', enum: datasourceIds, default: defaultDatasource },
        query_plan_id: { type: 'string' }, filename: { type: 'string', maxLength: 180 },
        expected_source_version: { type: 'string', minLength: 1, maxLength: 256 },
      }, required: ['sql', 'query_plan_id'], additionalProperties: false },
    },
    {
      name: 'deliver_query_result_for_user',
      description: confirmedScope + 'Execute one approved query once, pass rows/schema/context to the internal result Agent, and deliver the Agent-authored response and requested artifacts directly to the original trusted Feishu conversation. When the existing protected plugin capability and private tool authorization are configured, the internal Agent also uses the same ordinary lark-cli under the host-bound resource identity (bot or user as configured) for explicitly requested Lark resources. Resource identity is separate from the trusted human query identity and cannot be selected by model arguments. Missing bot application permissions do not authorize a personal OAuth fallback. Preserve these resource requirements in question; requested_outputs describes artifact categories, not a list of allowed business capabilities.',
      inputSchema: {
        type: 'object',
        properties: {
          sql: { type: 'string' },
          result_requirements: resultRequirementsSchema,
          analysis_detail: { type: 'string', enum: ['adaptive', 'brief'], default: 'adaptive',
            description: 'Use brief only when the user requests a concise answer: one direct answer plus material caveats; no repeated findings/sections or tables. Adaptive preserves full analysis structure. Does not change model thinking, output-token budget or requested files.' },
          datasource: { type: 'string', enum: datasourceIds, default: defaultDatasource },
          query_plan_id: { type: 'string' },
          question: {
            type: 'string', minLength: 1, maxLength: 4000,
            description: 'Faithfully pass the user\'s analysis task, confirmed scope, requested depth and output requirements. Do not narrow an open analysis request into a self-selected statistics checklist or add restrictions the user did not request. Preserve requested conclusion-first structure, meaningful headings, emphasis and lists; match depth to the question and available dimensions. Brief means concise wording, not a narrower analysis goal.',
          },
          requested_outputs: {
            type: 'array', minItems: 1, maxItems: 5, uniqueItems: true,
            items: { type: 'string', enum: ['analysis', 'excel', 'pdf', 'chart', 'document'] },
          },
          output_mode: {
            type: 'string',
            enum: ['analysis', 'excel', 'pdf', 'chart', 'document', 'feishu_doc'],
            description: 'Deprecated single-output compatibility field; prefer requested_outputs.',
          },
        },
        required: ['sql', 'query_plan_id', 'question'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_query_delivery_status_for_user',
      description: 'Read only the current trusted caller/app/session bound delivery status, safe analysis outcome (completed/degraded/unknown) and provider message IDs. Transport delivered is not proof of model success. No SQL/model call, result text, rows, filenames or local paths. In protected mode host_status_required delegates final state to botmux_result_delivery_status. Pending/unknown is not permission to resend.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    ...(dataMcpModelMode() === 'dual' ? [{
      name: 'inspect_registered_resources_for_user',
      description: 'Explicit read-only diagnosis of the current trusted human/app/session/result-bound signed Lark resource checkpoints. Uses the private bot executor; never exports credentials. Performs only exact Base/table GETs, returning identity binding, existence and bounded structural counts or fixed error codes; no SQL/model, rows, field names, arbitrary IDs, writes, retries or journal settlement. CLI success does not expose HTTP status; unavailable status remains unknown. Does not resume a business task.',
      inputSchema: {type:'object',properties:{},additionalProperties:false},
    }] : []),
    {
      name: 'continue_query_result_for_user',
      description: 'Continue from the caller-bound stored result through the internal result Agent without re-querying or exposing result data to the calling model. Each requested output category can be reserved once per trusted turn. A rate_limited response with reason=followup_output_already_reserved and task_accepted=false means this attempt did not start processing; inspect the existing task status, do not automatically retry or bypass the guard by changing categories or identity. It is not a timed cooldown.',
      inputSchema: {
        type: 'object',
        properties: {
          question: {
            type: 'string', minLength: 1, maxLength: 4000,
            description: 'Faithfully pass the user\'s follow-up task and requested depth for the existing caller-bound result. Do not replace it with a narrower statistics checklist or add unrequested restrictions. Preserve requested structure, emphasis and comparisons. Brief means concise wording, not a narrower analysis goal; this tool does not re-query data.',
          },
          analysis_detail: { type: 'string', enum: ['adaptive', 'brief'], default: 'adaptive',
            description: 'Select brief only for an explicitly concise user request; preserves the question and requested files while using one answer plus caveats.' },
          requested_outputs: {
            type: 'array', minItems: 1, maxItems: 5, uniqueItems: true,
            items: { type: 'string', enum: ['analysis', 'excel', 'pdf', 'chart', 'document'] },
          },
          output_mode: {
            type: 'string', enum: ['analysis', 'excel', 'pdf', 'chart', 'document', 'feishu_doc'],
            description: 'Deprecated single-output compatibility field; prefer requested_outputs.',
          },
        },
        required: ['question'],
        additionalProperties: false,
      },
    },
    {
      name: 'refresh_metadata_snapshot',
      description: 'Refresh the signed local metadata snapshot. Only a host-injected schedule_creator task with task/app/owner binding is accepted.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'search_metadata_snapshot',
      description: 'TChouse-C/ClickHouse discovery only: search the verified signed local metadata snapshot for candidate tables, fields, partitions, and metric definitions. Results are candidates, not a confirmed business source. requires_confirmation=true means multiple selectable table families tie in priority, query coverage and field relevance, or sibling field definitions conflict; equivalent siblings with known source/backend/database identity count as one choice without claiming business approval, counted before limit; candidate_tables gives up to ten summaries and candidate_tables_truncated discloses an incomplete summary: reconcile metric, business date, grain, units and coverage, and ask the user to resolve remaining ambiguity before SQL. Ranking first or returning a single candidate never proves business correctness or user approval; reuse an already confirmed plan without redundant confirmation. Never call this tool for an explicit DLC request with a fully qualified table; use validate_sql_for_user with datasource=dlc so the service performs live DLC metadata and permission checks. Never falls back to online metadata.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          priority: { type: 'string' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    {
      name: 'search_dlc_tables_for_user',
      description: 'DLC-only live table discovery under the trusted caller identity. Call only when the current user request explicitly names DLC/WeData or is a clear continuation of an already confirmed DLC query. If the current request does not name a source, default to TChouse-C/ClickHouse and use search_metadata_snapshot instead; never infer DLC from an earlier query or test. For an explicit DLC request, call this before generating SQL when the user has not supplied a verified database.table, or after DLC validation reports a metadata lookup failure. Never invent or fuzzy-rewrite a table name: use only authoritative candidates returned here; when requires_confirmation=true, ask the user to choose before validating SQL.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string', minLength: 1, maxLength: 500,
            description: 'Business phrase, metric, or suspected DLC table name from the user request.',
          },
          limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    {
      name: 'audit_ck_default_role_baseline',
      description: 'Schedule-only entry-point DEFAULT ROLE ALL baseline. Returns anomalous account names only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'inspect_ck_subjects_by_table',
      description: 'List effective direct and inherited SELECT holders for explicit ClickHouse tables from one entry point. Fixed template; never accepts SQL.',
      inputSchema: {
        type: 'object',
        properties: {
          target_tables: {
            type: 'array', minItems: 1, maxItems: 50,
            items: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*\\.[A-Za-z_][A-Za-z0-9_]*$' },
          },
        },
        required: ['target_tables'],
        additionalProperties: false,
      },
    },
    {
      name: 'inspect_ck_resources_by_subject',
      description: 'List direct and inherited ClickHouse resources for explicit accounts or roles from one entry point. Fixed template; never accepts SQL.',
      inputSchema: {
        type: 'object',
        properties: {
          target_accounts: {
            type: 'array', maxItems: 100,
            items: { type: 'string', minLength: 1, maxLength: 128 },
          },
          target_roles: {
            type: 'array', maxItems: 100,
            items: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
        additionalProperties: false,
      },
    },
  ];
  if (dataMcpModelMode() === 'single') {
    return tools.filter(tool => ![
      'deliver_query_result_for_user',
      'continue_query_result_for_user',
      'get_query_delivery_status_for_user',
    ].includes(tool.name));
  }
  // Dual raw queries are refused below; do not advertise a tool whose only
  // response cannot satisfy the host's receipt-only delivery contract.
  return tools.filter(tool => tool.name !== 'run_query_for_user');
}

input.on('line', (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (request.method === 'notifications/cancelled') { cancelPrivateToolCall(request.params?.requestId); return; }
  if (request.id === undefined) return;
  if (request.method === 'initialize') {
    ok(request.id, {
      protocolVersion: request.params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'data-mcp', version: packageVersion() },
    });
    return;
  }
  if (request.method === 'tools/list') {
    ok(request.id, { tools: toolSchemas() });
    return;
  }
  if (request.method === 'tools/call') {
    const caller = trustedCallerFrom(request);
    let protectedEgress = false;
    try {
      protectedEgress = receiptOnlyEnabled(dataMcpModelMode(), caller,
        nonBlankProcessEnv('DATA_MCP_RESULT_DELIVERY_READ_POLICY'));
    } catch {}
    modelEgressContext.run({ protected: protectedEgress, appId: caller?.requestLarkAppId, name: request.params?.name, caller }, async () => {
      try {
        await runPrivateToolCall(request, () => handleToolCall(request));
      } catch {
        if (protectedEgress && ['deliver_query_result_for_user', 'continue_query_result_for_user'].includes(request.params?.name)) {
          try { ok(request.id, protectedFailureDelivery(caller)); return; } catch {}
        }
        error(
          request.id,
          -32000,
          'data_mcp_plugin_error',
          'internal_error',
        );
      }
    });
    return;
  }
  if (request.method === 'ping') {
    ok(request.id, {});
    return;
  }
  error(request.id, -32601, 'Method not found');
});
