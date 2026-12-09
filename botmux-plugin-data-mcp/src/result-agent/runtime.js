import { numericContentRepairPayload } from './numeric-content-repair.js';
import { syntaxRepairPayload } from './json-syntax.js';
import { combineQuantitativeAudit } from './quantitative-audit.js';
import { createQuantitativeTaskRunner } from './quantitative-task.js';
import { RESULT_WORKER_TIMEOUT_MS, DEFAULT_MODEL_REQUEST_TIMEOUT_MS, RESULT_TOOL_TIMEOUT_MS } from './execution-budget.js';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { analyzeChunks, chunkConfig } from './chunk-analysis.js';
import { checkResultRequirements } from './result-requirements.js';
import { providerFailureDiagnostic } from './model-input.js';
import { pinnedModelLookup, resolvePrivateModelAddress } from '../mcp/private-network.js';
import { runNativeResultTask, runNativeQuantitativeFallback, UNREQUESTED_CHART_INSTRUCTION } from './native-cli.js';
import { combineNativeTiming } from './native-timing.js';
import { createTokenBudgetMemo } from './token-budget-memo.js';
const OUTPUTS=new Set(['analysis','excel','pdf','chart','document']);
const MAX_MODEL_PAYLOAD_BYTES=40*1024*1024;
const DEFAULT_MODEL_MAX_ATTEMPTS=2;
const DEFAULT_MODEL_RETRY_BASE_DELAY_MS=250;
const PROMPT_TEMPLATE_VERSION='result-agent-native-cli-v1';

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function attachAudit(error, audit) {
  const normalized = error instanceof Error ? error : new Error('result_agent_failed');
  normalized.resultAgentAudit = {...audit,status:'failed'};
  return normalized;
}

function modelConfig(runtimeConfig) {
  const endpointValue = runtimeConfig.value('DATA_MCP_RESULT_MODEL_ENDPOINT');
  const model = runtimeConfig.value('DATA_MCP_RESULT_MODEL');
  const allowedHosts = new Set((runtimeConfig.value('DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS') || '')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
  if (!endpointValue || !model || allowedHosts.size === 0) throw new Error('result_agent_not_configured');
  const endpoint = new URL(endpointValue);
  if (!['http:', 'https:'].includes(endpoint.protocol)
    || endpoint.username || endpoint.password
    || !allowedHosts.has(endpoint.hostname.toLowerCase())) {
    throw new Error('result_agent_endpoint_not_allowed');
  }
  const boundedInteger = (name, fallback, minimum, maximum) => {
    const raw = runtimeConfig.value(name);
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
      throw new Error('result_agent_invalid_retry_config');
    }
    return parsed;
  };
  const maxTokens = boundedInteger('DATA_MCP_RESULT_MODEL_MAX_TOKENS', undefined, 256, Number.MAX_SAFE_INTEGER);
  const tokenCap = boundedInteger('DATA_MCP_RESULT_MODEL_MAX_TOKENS_CAP', undefined, maxTokens ?? 256, Number.MAX_SAFE_INTEGER);
  const thinking = runtimeConfig.value('DATA_MCP_RESULT_MODEL_ENABLE_THINKING');
  if (thinking !== undefined && !['true', 'false', '1', '0'].includes(String(thinking).toLowerCase())) {
    throw new Error('result_agent_invalid_model_config');
  }
  const rawTemperature = runtimeConfig.value('DATA_MCP_RESULT_MODEL_TEMPERATURE');
  const temperature = rawTemperature === undefined || rawTemperature === '' ? undefined : Number(rawTemperature);
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) throw new Error('result_agent_invalid_model_config');
  let tokenizeEndpoint;
  const tokenUrl=runtimeConfig.value('DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT');
  if(tokenUrl){tokenizeEndpoint=new URL(tokenUrl);if(tokenizeEndpoint.origin!==endpoint.origin || tokenizeEndpoint.username || tokenizeEndpoint.password || tokenizeEndpoint.hash) throw new Error('result_agent_invalid_model_config');}
  return {
    endpoint,
    tokenizeEndpoint,
    model,
    apiKey: runtimeConfig.value('DATA_MCP_RESULT_MODEL_API_KEY'),
    maxTokens, tokenCap, temperature,
    enableThinking: thinking === undefined ? undefined : ['true', '1'].includes(String(thinking).toLowerCase()),
    maxAttempts: boundedInteger('DATA_MCP_RESULT_MODEL_MAX_ATTEMPTS', DEFAULT_MODEL_MAX_ATTEMPTS, 1, 4),
    retryBaseDelayMs: boundedInteger(
      'DATA_MCP_RESULT_MODEL_RETRY_BASE_DELAY_MS',
      DEFAULT_MODEL_RETRY_BASE_DELAY_MS,
      0,
      2_000,
    ),
    requestTimeoutMs: boundedInteger(
      'DATA_MCP_RESULT_MODEL_REQUEST_TIMEOUT_MS',
      DEFAULT_MODEL_REQUEST_TIMEOUT_MS,
      1_000,
      RESULT_TOOL_TIMEOUT_MS,
    ),
  };
}

function samplingFields(config) {
  return {
    ...(config.temperature === undefined ? {} : {temperature: config.temperature}),
    ...(config.enableThinking === undefined ? {} : {chat_template_kwargs: {enable_thinking: config.enableThinking}}),
  };
}

/** Capacity contains no result rows. A trusted caller may overlap this request
 * with its database query; task workers verify its model/origin and age. */
export async function prepareModelCapacity({ runtimeConfig, deadlineMs, onTestExceptionUsed }) {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= Date.now()) throw new Error('result_agent_timeout');
  const config = { ...modelConfig(runtimeConfig), deadlineMs };
  if (!config.tokenizeEndpoint) throw new Error('result_agent_token_budget_unavailable');
  requireTime(config);
  const response = await postModelAttempt({ ...config, endpoint: config.tokenizeEndpoint,
    requestTimeoutMs: Math.min(config.requestTimeoutMs, 30000) }, JSON.stringify({
    model: config.model, messages: [{ role: 'user', content: 'capacity' }],
    add_generation_prompt: true, return_token_strs: false,
  }), runtimeConfig, onTestExceptionUsed, 'tokenize');
  const contextLimitTokens = response.data?.max_model_len;
  if (!Number.isSafeInteger(contextLimitTokens) || contextLimitTokens < 1) throw new Error('result_agent_token_budget_unavailable');
  return { model: config.model, endpoint: config.tokenizeEndpoint.href, contextLimitTokens, checkedAt: Date.now(), deadlineMs };
}

export function validatePreparedModelCapacity(value, config) {
  if (!value || value.model !== config.model || value.endpoint !== config.tokenizeEndpoint?.href
    || !Number.isSafeInteger(value.contextLimitTokens) || value.contextLimitTokens < 1
    || !Number.isFinite(value.checkedAt) || value.checkedAt > Date.now()
    || !Number.isFinite(value.deadlineMs) || value.deadlineMs <= value.checkedAt
    || Date.now() - value.checkedAt > RESULT_TOOL_TIMEOUT_MS || value.deadlineMs <= Date.now()) {
    throw new Error('result_agent_token_budget_unavailable');
  }
  return value.contextLimitTokens;
}

function requireTime(config) {
  if(config.signal?.aborted)throw new Error('result_agent_cli_stopped');
  if(Number.isSafeInteger(config.parentPid)&&(process.ppid!==config.parentPid||!process.connected))throw new Error('result_agent_parent_disconnected');
  if (Number.isFinite(config.deadlineMs) && Date.now() >= config.deadlineMs) throw new Error('result_agent_timeout');
}

function modelRequestRetryable(error) {
  if (error?.message === 'result_agent_timeout' || error?.message === 'result_agent_network_error') return true;
  const match = /^result_agent_http_([1-5][0-9]{2})$/.exec(error?.message || '');
  if (!match) return false;
  const status = Number(match[1]);
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

async function retryDelay(milliseconds, config) {
  requireTime(config);
  const remaining=config.deadlineMs ? config.deadlineMs-Date.now() : Infinity;
  const wait=Math.min(milliseconds,remaining);
  if(wait>0) await new Promise(resolve=>setTimeout(resolve,wait));
  if(wait<milliseconds) throw new Error('result_agent_timeout');
  requireTime(config);
}

export async function postModelAttempt(config, body, runtimeConfig, onTestExceptionUsed, mode = 'chat') {
  const startedAt = Date.now();
  requireTime(config);
  const localDeadline=startedAt+config.requestTimeoutMs < (config.deadlineMs??Infinity);
  const absoluteDeadline=Math.min(startedAt+config.requestTimeoutMs, config.deadlineMs??Infinity);
  let timeoutCode='result_agent_timeout';
  const abortError=()=>new Error(config.signal?.aborted?'result_agent_cli_stopped':timeoutCode);
  const controller=new AbortController(); let timer;
  const abort=()=>controller.abort();
  config.signal?.addEventListener('abort',abort,{once:true});
  const timeout=new Promise((_,reject)=>{
    timer=setTimeout(()=>{timeoutCode=config.failOnHttpHeaders && localDeadline?'result_agent_model_request_timeout':'result_agent_timeout';controller.abort();reject(abortError());},Math.max(1,absoluteDeadline-Date.now()));
  });
  let response;
  try {
    const operation=(async()=>{
      const pinned=await resolvePrivateModelAddress(config.endpoint.hostname,undefined,{
        testException:runtimeConfig.value('DATA_MCP_RESULT_MODEL_TEST_EXCEPTION'),onTestExceptionUsed,
      });
      requireTime(config);
      if(controller.signal.aborted) throw abortError();
      if(Date.now()>=absoluteDeadline) throw new Error('result_agent_timeout');
      return new Promise((resolvePromise,rejectPromise)=>{
        const transport=config.endpoint.protocol==='https:'?httpsRequest:httpRequest;
        const req=transport(config.endpoint,{
          method:'POST',signal:controller.signal,
          headers:{'content-type':'application/json','content-length':Buffer.byteLength(body),
            ...(config.apiKey?{authorization:`Bearer ${config.apiKey}`}:{})},
          lookup:pinnedModelLookup(pinned.address,pinned.family),
          ...(config.endpoint.protocol==='https:'?{servername:config.endpoint.hostname}:{}),
        },res=>{
          if(config.failOnHttpHeaders && (res.statusCode < 200 || res.statusCode >= 300)) {
            rejectPromise(new Error(`result_agent_http_${res.statusCode}`)); res.destroy(); return;
          }
          const chunks=[];let responseBytes=0;
          res.on('error',error=>rejectPromise(controller.signal.aborted?abortError():error));
          res.on('data',chunk=>{
            responseBytes+=chunk.length;
            if(responseBytes>MAX_MODEL_PAYLOAD_BYTES){req.destroy(new Error('result_agent_response_too_large'));return;}
            chunks.push(chunk);
          });
          res.on('end',()=>resolvePromise({ok:res.statusCode>=200&&res.statusCode<300,status:res.statusCode,
            requestId:res.headers['x-request-id']||res.headers['request-id'],text:Buffer.concat(chunks).toString('utf8')}));
        });
        req.on('error',error=>rejectPromise(config.signal?.aborted ? new Error('result_agent_cli_stopped') : controller.signal.aborted||error?.message==='result_agent_timeout'
          ? abortError() : error?.message==='result_agent_response_too_large'?error:new Error('result_agent_network_error')));
        req.end(body);
      });
    })();
    response=await Promise.race([operation,timeout]);
    requireTime(config);
  } finally {clearTimeout(timer);config.signal?.removeEventListener('abort',abort);}
  const responseTrace = {
    requestId: typeof response.requestId === 'string' ? response.requestId : null,
    latencyMs: Date.now() - startedAt,
    httpStatus: response.status,
  };
  if (!response.ok) {
    const error = new Error(`result_agent_http_${response.status}`);
    error.modelTrace = { ...responseTrace, ...providerFailureDiagnostic(response.text) };
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(response.text); } catch {
    const error = new Error('result_agent_invalid_json');
    error.modelTrace = responseTrace;
    throw error;
  }
  if (mode === 'tokenize') return { data: parsed, trace: responseTrace };
  const message = parsed?.choices?.[0]?.message;
  const finishReason = parsed?.choices?.[0]?.finish_reason;
  const optionalInteger = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const trace = {
    requestId: responseTrace.requestId || parsed?.id,
    responseModel: typeof parsed?.model === 'string' ? parsed.model : null,
    latencyMs: responseTrace.latencyMs, httpStatus: responseTrace.httpStatus,
    finishReason: typeof finishReason === 'string' ? finishReason : undefined,
    promptTokens: optionalInteger(parsed?.usage?.prompt_tokens),
    completionTokens: optionalInteger(parsed?.usage?.completion_tokens),
    reasoningTokens: optionalInteger(parsed?.usage?.completion_tokens_details?.reasoning_tokens),
  };
  if (finishReason === 'length') {
    const error = new Error('result_agent_output_truncated');
    error.modelTrace = trace;
    throw error;
  }
  if (!message || typeof message !== 'object') {
    const error = new Error('result_agent_invalid_response');
    error.modelTrace = responseTrace;
    throw error;
  }
  return {
    message,
    trace: {
      ...trace,
      outputHash: sha256(stableJson(message)),
    },
  };
}

async function postModel(config, payload, runtimeConfig, onTestExceptionUsed) {
  const startedAt = Date.now();
  const current = { ...payload };
  let attempts = 0; let retries = 0; let pendingRetry = false; let expansions = 0; let reductions = 0; let contextCeiling;
  let budget; let budgetPreflights=0;
  const usage = {};
  const collect = trace => {
    for (const key of ['promptTokens', 'completionTokens', 'reasoningTokens']) {
      if (Number.isSafeInteger(trace?.[key])) usage[key] = (usage[key] || 0) + trace[key];
    }
  };
  const decorate = trace => ({
    ...trace, ...budget, ...usage, latencyMs: Date.now() - startedAt,
    modelBudgetPreflights: budgetPreflights,
    modelAttemptCount: attempts, modelRetriesUsed: retries, modelBudgetExpansions: expansions,
    modelMaxTokens: current.max_tokens, modelTokenCap: config.tokenCap, modelBudgetReductions: reductions,
    modelEnableThinking: config.enableThinking, modelTemperature: config.temperature,
  });
  for (;;) {
    try {requireTime(config);} catch(error){error.modelTrace=decorate({});throw error;}
    if(Buffer.byteLength(JSON.stringify(current))>MAX_MODEL_PAYLOAD_BYTES){const error=new Error('result_agent_payload_too_large');error.modelTrace=decorate({});throw error;}
    if(config.tokenizeEndpoint && !budget){
      budgetPreflights+=1;
      try {
        const tokenized=config.measureTokenBudget ? await config.measureTokenBudget(current)
          : await postModelAttempt({...config,endpoint:config.tokenizeEndpoint,requestTimeoutMs:Math.min(config.requestTimeoutMs,30000)},JSON.stringify({
          model:current.model,messages:current.messages,tools:current.tools,
          chat_template_kwargs:current.chat_template_kwargs,add_generation_prompt:true,return_token_strs:false,
        }),runtimeConfig,onTestExceptionUsed,'tokenize').then(({data})=>({inputTokens:data?.count,contextLimitTokens:data?.max_model_len}));
        const count=tokenized.inputTokens;const limit=tokenized.contextLimitTokens;
        if(!Number.isSafeInteger(count)||count<0||!Number.isSafeInteger(limit)||limit<1) throw new Error('result_agent_token_budget_unavailable');
        budget={inputTokens:count,contextLimitTokens:limit,tokenBudgetStatus:'checked',tokenBudgetMargin:1024};
        const available=limit-count-budget.tokenBudgetMargin;
        if(available<256){const error=new Error('result_agent_context_budget_exceeded');error.modelTrace={...budget,providerErrorCategory:'context_length'};throw error;}
        contextCeiling=available;
        if(current.max_tokens===undefined){current.max_tokens=Math.min(available,config.tokenCap??available);}
        else if(current.max_tokens>available){current.max_tokens=available;reductions+=1;}
      }catch(issue){
        const error=issue?.message==='result_agent_context_budget_exceeded'||(issue?.message==='result_agent_timeout'&&Date.now()>=config.deadlineMs)?issue:new Error('result_agent_token_budget_unavailable');
        error.modelTrace=decorate({tokenBudgetStatus:error.message==='result_agent_timeout'?'interrupted':'unavailable',...issue?.modelTrace,...budget});throw error;
      }
    }
    const body = JSON.stringify(current);
    if (Buffer.byteLength(body) > MAX_MODEL_PAYLOAD_BYTES) throw new Error('result_agent_payload_too_large');
    if(pendingRetry){retries++;pendingRetry=false;}
    attempts += 1;
    try {
      const response = await postModelAttempt(config, body, runtimeConfig, onTestExceptionUsed);
      collect(response.trace);
      return { ...response, trace: decorate(response.trace) };
    } catch (error) {
      collect(error?.modelTrace);
      const trace = error?.modelTrace || {};
      if (error?.message === 'result_agent_http_400' && trace.providerErrorCategory === 'context_length'
        && reductions === 0 && Number.isSafeInteger(trace.contextLimitTokens) && Number.isSafeInteger(trace.inputTokens)) {
        const available = trace.contextLimitTokens - trace.inputTokens - 32;
        if (available >= 256 && (current.max_tokens === undefined || available < current.max_tokens)) {
          reductions += 1; contextCeiling = available; current.max_tokens = available; continue;
        }
      }
      const ceiling = Math.min(config.tokenCap ?? Infinity, contextCeiling ?? Infinity);
      if (error?.message === 'result_agent_output_truncated' && expansions === 0 && Number.isFinite(ceiling) && current.max_tokens < ceiling) {
        expansions += 1;
        current.max_tokens = ceiling;
        continue;
      }
      if (!modelRequestRetryable(error) || retries >= config.maxAttempts - 1) {
        if (error instanceof Error) error.modelTrace = decorate(error.modelTrace || {});
        throw error;
      }
      try {await retryDelay(config.retryBaseDelayMs * (2 ** retries),config);}
      catch(issue){issue.modelTrace=decorate(trace);throw issue;}
      pendingRetry=true;
    }
  }
}

function columnNames(result) {
  const columns = Array.isArray(result.columns) ? result.columns : [];
  const names = columns.map(column => typeof column === 'string' ? column : column?.name)
    .filter(name => typeof name === 'string' && name.trim()).map(name => name.trim());
  if (names.length) return names;
  const first = Array.isArray(result.rows) ? result.rows[0] : undefined;
  return first && !Array.isArray(first) && typeof first === 'object' ? Object.keys(first) : [];
}

function normalizedRows(result, columns) {
  const rows = Array.isArray(result.rows) ? result.rows : Array.isArray(result.data) ? result.data : [];
  return rows.map(row => {
    if (Array.isArray(row)) return Object.fromEntries(columns.map((column, index) => [column, row[index] ?? null]));
    if (row && typeof row === 'object') return Object.fromEntries(columns.map(column => [column, row[column] ?? null]));
    throw new Error('result_agent_invalid_rows');
  });
}

function resultEnvelope(result, resultContext) {
  const columns = columnNames(result);
  if (!columns.length) throw new Error('result_agent_schema_missing');
  const rows = normalizedRows(result, columns);
  const context = validateCanonicalContext(resultContext);
  return {
    manifest: {
      schema_version: 1,
      datasource: typeof result.datasource === 'string' ? result.datasource : 'tchouse-c',
      columns: (Array.isArray(result.columns) ? result.columns : columns).map(column => (
        typeof column === 'string' ? { name: column } : column
      )),
      row_count: Number.isSafeInteger(result.row_count) ? result.row_count : rows.length,
      rows_before_limit_at_least: Number.isSafeInteger(result.rows_before_limit_at_least)
        ? result.rows_before_limit_at_least : null,
      effective_limit: Number.isSafeInteger(result.effective_limit) ? result.effective_limit : null,
      row_limit_evidence: Number.isSafeInteger(result.effective_limit) && result.effective_limit > 0
        ? { status: 'known', value: result.effective_limit }
        : { status: 'not_provided', value: null },
      truncated: result.truncated === true,
      truncation_uncertain: result.truncation_uncertain === true,
      user_limit_reached: result.user_limit_reached === true,
      user_limit_notice: typeof result.user_limit_notice === 'string' ? result.user_limit_notice : null,
      limit_notice: typeof result.limit_notice === 'string' ? result.limit_notice : null,
      limit_injected: result.limit_injected === true,
      limit_capped: result.limit_capped === true,
      quality_warnings: Array.isArray(result.quality_warnings) ? result.quality_warnings : [],
      context,
    },
    columns,
    rows,
  };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function validateCanonicalContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('result_agent_context_missing');
  const integrity = value.integrity;
  const unsigned = { ...value };
  delete unsigned.integrity;
  const expected = createHash('sha256').update(stableJson(unsigned)).digest('hex');
  const stringArrays = ['tables', 'metric_columns', 'metric_expressions', 'filter_predicates', 'time_range_predicates', 'grouping_columns'];
  if (value.schema_version !== 1
    || value.provenance !== 'data_mcp_validated_query_plan'
    || typeof value.datasource !== 'string'
    || stringArrays.some(key => !Array.isArray(value[key]) || value[key].some(item => typeof item !== 'string'))
    || !Array.isArray(value.returned_columns)
    || value.returned_columns.some(column => !column || typeof column.name !== 'string' || typeof column.type !== 'string')
    || value.unit?.status !== 'not_inferred_from_sql'
    || value.timezone?.status !== 'database_session_default'
    || integrity?.algorithm !== 'sha256'
    || integrity?.digest !== expected) {
    throw new Error('result_agent_context_invalid');
  }
  return value;
}

function validateAuthoredNarrative(markdown, resourceUrls = []) {
  let normalized = String(markdown).normalize('NFKC');
  const allowed = new Set(resourceUrls.map(value => new URL(value).href));
  normalized = normalized.replace(/https?:\/\/[^\s<>\x22\x60\\\])}]+/giu, value => {
    try { return allowed.has(new URL(value).href) ? '[verified-resource]' : value; } catch { return value; }
  });
  if (/<\/?(?:script|style|iframe)\b|javascript:|file:\/\/|https?:\/\//iu.test(normalized)) {
    throw new Error('result_agent_invalid_analysis_markdown');
  }
}

function normalizedOutputs(requestedOutputs) {
  const outputs = Array.isArray(requestedOutputs) ? [...new Set(requestedOutputs)] : [];
  if (!outputs.length || outputs.length > 5 || outputs.some(output => !OUTPUTS.has(output))) {
    throw new Error('result_agent_invalid_outputs');
  }
  return outputs;
}

function combinedModelTrace(previous, next, repair = false) {
  const usage = Object.fromEntries(['promptTokens', 'cachedPromptTokens', 'completionTokens', 'reasoningTokens'].flatMap(key => (
    Number.isSafeInteger(previous[key]) || Number.isSafeInteger(next[key])
      ? [[key, (previous[key] || 0) + (next[key] || 0)]] : []
  )));
  return {
    ...Object.fromEntries(['tokenBudgetStatus','inputTokens','contextLimitTokens','tokenBudgetMargin'].filter(key=>previous[key]!==undefined).map(key=>[key,previous[key]])),
    ...next, ...usage, ...combineNativeTiming(previous,next),
    ...combineQuantitativeAudit(previous, next),
    latencyMs: (previous.latencyMs || 0) + (next.latencyMs || 0),
    modelAttemptCount: (previous.modelAttemptCount || 0) + (next.modelAttemptCount || 0),
    modelRetriesUsed: (previous.modelRetriesUsed || 0) + (next.modelRetriesUsed || 0),
    modelRepairCount: (previous.modelRepairCount || 0) + (next.modelRepairCount || 0) + (repair ? 1 : 0),
    modelPlanningRounds: (previous.modelPlanningRounds || 0) + (next.modelPlanningRounds || 0),
    modelBudgetExpansions: (previous.modelBudgetExpansions || 0) + (next.modelBudgetExpansions || 0),
    modelBudgetReductions: (previous.modelBudgetReductions || 0) + (next.modelBudgetReductions || 0),
    modelBudgetPreflights: (previous.modelBudgetPreflights || 0) + (next.modelBudgetPreflights || 0),
  };
}

export async function runInternalResultAgent(options) {
  const legacyExecutor=options.runtimeConfig.value('DATA_MCP_RESULT_EXECUTOR');
  if(legacyExecutor&&legacyExecutor!=='native_cli')throw new Error('result_agent_legacy_executor_removed');
  const outputs=normalizedOutputs(options.requestedOutputs);
  const detail=options.analysisDetail??'adaptive';
  if(!['adaptive','brief'].includes(detail))throw new Error('result_agent_invalid_analysis_detail');
  const envelope=resultEnvelope(options.result,options.result?.result_context);
  let completenessAudit;
  try{completenessAudit=checkResultRequirements(options.result,envelope,options.resultRequirements);}
  catch(error){throw attachAudit(error,{schemaVersion:1,promptTemplateVersion:PROMPT_TEMPLATE_VERSION,...error.resultAgentAudit});}
  envelope.manifest.control_columns=options.resultRequirements?[options.resultRequirements.expected_row_count_column]:[];
  const config={...modelConfig(options.runtimeConfig),parentPid:options.parentPid,deadlineMs:Number.isFinite(options.deadlineMs)?options.deadlineMs:Date.now()+RESULT_WORKER_TIMEOUT_MS-500};
    const nativeAudit={schemaVersion:1,...completenessAudit,executionStrategy:'direct',inputRowCount:envelope.rows.length,tokenBudgetStatus:'unavailable',
      modelId:config.model,promptTemplateVersion:'result-agent-native-cli-v1',inputEncoding:'protected-file-v1'};
    if(!config.tokenizeEndpoint)throw attachAudit(new Error('result_agent_token_budget_unavailable'),{...nativeAudit,tokenBudgetStatus:'unavailable'});
    const budgetMemo=createTokenBudgetMemo({ ensureTime:()=>requireTime(config), measure:async body=>{
      const counted=await postModelAttempt({...config,endpoint:config.tokenizeEndpoint,requestTimeoutMs:Math.min(config.requestTimeoutMs,30000)},body,options.runtimeConfig,options.onTestExceptionUsed,'tokenize');
      return {inputTokens:counted.data?.count,contextLimitTokens:counted.data?.max_model_len};
    }});
    try{
      requireTime(config);
      const capacity = options.modelCapacity ?? await prepareModelCapacity({ runtimeConfig: options.runtimeConfig,
        deadlineMs: config.deadlineMs, onTestExceptionUsed: options.onTestExceptionUsed });
      const limit = validatePreparedModelCapacity(capacity, config);
      nativeAudit.tokenBudgetStatus='checked';
      const recoverySource = options.numericVerification ? JSON.stringify(envelope) : undefined;
      const syntaxRepairBudget = {used:false};
      const contentRepairBudget = {used:false};
      const requestQuantitativeRepair = async (repairPayload, {signal,onRequest,deadlineMs=config.deadlineMs}) => {
        const syntaxConfig={...config,deadlineMs:Math.min(config.deadlineMs,deadlineMs),signal,failOnHttpHeaders:true};
        try {
          requireTime(syntaxConfig);
          const payload={...repairPayload,...samplingFields(config)};
          const counted=await postModelAttempt({...syntaxConfig,endpoint:config.tokenizeEndpoint,
            requestTimeoutMs:Math.min(config.requestTimeoutMs,30000)},JSON.stringify({...payload,add_generation_prompt:true}),
            options.runtimeConfig,options.onTestExceptionUsed,'tokenize');
          const {count,max_model_len:limit}=counted.data||{};
          if(!Number.isSafeInteger(count)||count<0||!Number.isSafeInteger(limit)||limit-count-1024<256)
            throw new Error('result_agent_model_request_failed');
          payload.max_tokens=Math.min(config.maxTokens??Infinity,config.tokenCap??Infinity,limit-count-1024);
          requireTime(syntaxConfig); onRequest();
          // Exactly one inference request: no tools, retry, expansion or CLI
          // restart, so a revision cannot replay a user-resource write.
          const response=await postModelAttempt(syntaxConfig,JSON.stringify(payload),options.runtimeConfig,options.onTestExceptionUsed);
          return typeof response.message?.content==='string'?response.message.content:null;
        } catch(error) {
          requireTime(syntaxConfig);
          if(['result_agent_network_error','result_agent_invalid_json','result_agent_invalid_response','result_agent_output_truncated'].includes(error.message)
            || /^result_agent_http_(?!401$|403$)[45][0-9]{2}$/.test(error.message)) throw new Error('result_agent_model_request_failed');
          throw error;
        }
      };
      const repairQuantitativeSyntax = options.numericVerification ? info =>
        requestQuantitativeRepair(syntaxRepairPayload(config.model,info),info) : undefined;
      const repairQuantitativeContent = options.numericVerification ? info =>
        requestQuantitativeRepair(numericContentRepairPayload(config.model,{...info,envelope,question:options.question,chartInstruction:outputs.includes('chart')?'':UNREQUESTED_CHART_INSTRUCTION}),info) : undefined;
      const run=createQuantitativeTaskRunner({ runTask:runNativeResultTask,
        recoverTask: options.numericVerification ? task => runNativeQuantitativeFallback({ ...task, envelope: JSON.parse(recoverySource) }) : undefined,
        taskOptions:{...options,repairQuantitativeSyntax,syntaxRepairBudget,repairQuantitativeContent,contentRepairBudget,config:{...config,contextLimitTokens:limit},envelope,outputs,validateNarrative:validateAuthoredNarrative},
        checkTime:()=>requireTime(config), combineAudit:combinedModelTrace });
      let result;
      try{result=await run({});}
      catch(first){
        if(!['result_agent_context_budget_exceeded','result_agent_payload_too_large'].includes(first.message) || first.resultAgentAudit?.hostToolEffectsPossible)throw first;
        let chunks;
        try{
        const settings=chunkConfig(options.runtimeConfig);
        if(!settings.enabled)throw first;
        requireTime(config);
        const measure=async payload=>{
          requireTime(config);
          return budgetMemo.measure(payload);
        };
        nativeAudit.contextFallbackReason='context_budget';nativeAudit.executionStrategy='chunked';
        const raw=JSON.stringify({manifest:envelope.manifest,rows:envelope.rows});
        nativeAudit.originalInputBytes=Buffer.byteLength(raw);nativeAudit.sourceInputHash=sha256(raw);
          chunks=await analyzeChunks({envelope,question:options.question,config:settings,model:config.model,sampling:{...samplingFields(config),...(config.maxTokens===undefined?{}:{max_tokens:config.maxTokens})},deadlineMs:config.deadlineMs,
            narrative:validateAuthoredNarrative,combine:combinedModelTrace,measure,
            call:(payload,maxTokens)=>postModel({...config,maxTokens,tokenCap:config.tokenCap,measureTokenBudget:payload=>budgetMemo.measure(payload)},payload,options.runtimeConfig,options.onTestExceptionUsed)});
          Object.assign(nativeAudit,chunks.audit,{chunkCoverageHash:chunks.coverageHash});
          result=await run({contextEvidence:{source_catalog:chunks.sourceCatalog,chunk_summaries:chunks.summaries}});
          result.audit=combinedModelTrace(combinedModelTrace(first.resultAgentAudit||{},chunks.trace,false),result.audit,false);
        }catch(error){
          if(error===first)throw first;
          const preceding=combinedModelTrace(first.resultAgentAudit||{},chunks?.trace||{},false);
          const failed={...error.modelTrace,...error.resultAgentAudit};
          throw attachAudit(error,{...nativeAudit,...combinedModelTrace(preceding,failed,false)});
        }
      }
      return {...result,audit:{...nativeAudit,...result.audit,...budgetMemo.audit(),contextLimitTokens:limit,modelBudgetPreflights:(result.audit.modelBudgetPreflights||0)+1,status:'succeeded'}};
    }catch(error){
      if(nativeAudit.tokenBudgetStatus!=='checked'&&['result_agent_timeout','result_agent_parent_disconnected'].includes(error?.message))nativeAudit.tokenBudgetStatus='interrupted';
      throw attachAudit(error,{...nativeAudit,...error.resultAgentAudit,...budgetMemo.audit(),status:'failed'});
    }
}
