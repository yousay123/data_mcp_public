import { startTaskDiagnosticCleanup } from '../result-agent/task-diagnostics.js';
import { prepareResultTransfer } from './result-transfer.js';
import { RESULT_WORKER_TIMEOUT_MS } from '../result-agent/execution-budget.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { cleanupResultTask, sweepStaleResultTasks } from './task-cleanup.js';

const MAX_IPC_BYTES = 40 * 1024 * 1024;
// Leave enough room for a bounded model retry while still returning a
// controlled error before the outer Data MCP tool deadline.
const AGENT_TIMEOUT_MS = RESULT_WORKER_TIMEOUT_MS;
const workerPath = fileURLToPath(new URL('../result-agent/worker.js', import.meta.url));
const CONFIG_KEYS = [
  'DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID',
  'DATA_MCP_RESULT_EXECUTOR',
  'DATA_MCP_RESULT_CLI_BIN',
  'DATA_MCP_RESULT_CLI_KIND',
  'DATA_MCP_RESULT_CLI_READONLY_ROOTS',
  'DATA_MCP_RESULT_CLI_PYTHON',
  'DATA_MCP_RESULT_CLI_PREVIEW_COMMAND',
  'DATA_MCP_RESULT_MODEL_ENDPOINT',
  'DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT',
  'DATA_MCP_RESULT_CHUNKING',
  'DATA_MCP_RESULT_CHUNK_TARGET_TOKENS',
  'DATA_MCP_RESULT_CHUNK_MAX_CHUNKS',
  'DATA_MCP_RESULT_CHUNK_CONCURRENCY',
  'DATA_MCP_RESULT_CHUNK_SUMMARY_TOKENS',
  'DATA_MCP_RESULT_CHUNK_EVIDENCE_ROUNDS',
  'DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS',
  'DATA_MCP_RESULT_MODEL',
  'DATA_MCP_RESULT_MODEL_API_KEY',
  'DATA_MCP_RESULT_MODEL_MAX_ATTEMPTS',
  'DATA_MCP_RESULT_MODEL_RETRY_BASE_DELAY_MS',
  'DATA_MCP_RESULT_MODEL_REQUEST_TIMEOUT_MS',
  'DATA_MCP_RESULT_MODEL_MAX_TOKENS',
  'DATA_MCP_RESULT_MODEL_MAX_TOKENS_CAP',
  'DATA_MCP_RESULT_MODEL_ENABLE_THINKING',
  'DATA_MCP_RESULT_MODEL_TEMPERATURE',
  'DATA_MCP_RESULT_MODEL_TEST_EXCEPTION',
];

export function resultWorkerEnvironment(env=process.env) {
  const keys=['PATH','TMPDIR','TMP','TEMP'];
  if(env.BOTMUX_FENCED_RUN==='1')keys.push('BOTMUX_FENCED_RUN','BOTMUX_TMUX_FENCE_LOG','BOTMUX_TMUX_SERVER_LOG','BOTMUX_TEST_SANDBOX_SCRIPT_LOG','BOTMUX_TMUX_FENCE_PARENT','BOTMUX_TMUX_FENCE_ROOTS','TMUX_TMPDIR','BOTMUX_HC_FENCE_LOG','BOTMUX_HC_BIN','HC_SESSION');
  return Object.fromEntries(keys.flatMap(key=>typeof env[key]==='string'?[[key,env[key]]]:[]));
}

export async function runIsolatedResultAgent(options) {
  const startedAt=Date.now();
  const taskId=randomUUID();
  sweepStaleResultTasks(options.pluginHome);
  startTaskDiagnosticCleanup(options);
  let completed = false;
  let transfer;
  let transferMetadata={resultTransferMode:'plain'};
  try {
  if (Number.isFinite(options.timeoutMs) && options.timeoutMs <= 0) {
    throw new Error('result_agent_timeout');
  }
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.min(AGENT_TIMEOUT_MS, options.timeoutMs)) : AGENT_TIMEOUT_MS;
  const request = {
    taskId,
    parentPid:process.pid,
    cleanupDeadlineMs: startedAt+timeoutMs,
    deadlineMs: startedAt+timeoutMs-Math.min(500,timeoutMs/10),
    modelCapacity: options.modelCapacity,
    numericVerification: options.numericVerification === true,
    trustedAppId: options.trustedAppId,
    hostToolAvailable: typeof options.executeHostTool === 'function',
    trustedResourceUrls: options.trustedResourceUrls,
    result: options.result,
    resultRequirements: options.resultRequirements,
    question: options.question,
    requestedOutputs: options.requestedOutputs,
    analysisDetail: options.analysisDetail,
    pluginHome: options.pluginHome,
    config: Object.fromEntries(CONFIG_KEYS.map(key => [key, options.runtimeConfig.value(key)])),
  };
  // Reuse exactly the same serialized result if the IPC envelope needs compression.
  // Do not first stringify a large containing request and then encode its rows again.
  const serializedResult = JSON.stringify(options.result);
  if (typeof serializedResult !== 'string') throw new Error('result_agent_ipc_invalid_result');
  delete request.result;
  const header = JSON.stringify(request);
  let body = `${header.slice(0, -1)},"result":${serializedResult}}\n`;
  if(Buffer.byteLength(body)>1024*1024){
    transfer=prepareResultTransfer(options.result,options.pluginHome,5*1024*1024,{anonymous:true,serialized:serializedResult});
    transferMetadata=transfer.metadata;
    delete request.result;request.resultTransfer=transfer.transfer;
    body=`${JSON.stringify(request)}\n`;
  }
  if(Date.now()>=request.deadlineMs)throw new Error('result_agent_timeout');
  if (Buffer.byteLength(body) > MAX_IPC_BYTES) throw new Error('result_agent_ipc_payload_too_large');
  const result=await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath], {
      env: resultWorkerEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe', transfer?.descriptor??'ignore', 'ipc'],
    });
    transfer?.releaseDescriptor?.();
    child.on('message', async message => {
      if (message?.type !== 'protected_tool_request' || typeof message.id !== 'string') return;
      let result;
      try {
        if (!options.executeHostTool) throw new Error('protected_tool_unavailable');
        result = await options.executeHostTool({ callId: message.id, args: message.args, files: message.files, deadlineMs: Math.min(request.deadlineMs, message.deadlineMs) });
      } catch (error) {
        result = { exitCode: 77, stdout: '', stderr: /^protected_tool_[a-z_]+$/.test(error?.message) ? error.message : 'protected_tool_outcome_unknown', effectsPossible: true };
      }
      if (child.connected) child.send({ type: 'protected_tool_result', id: message.id, result });
    });
    let stdout = '';
    let stderrBytes = 0;
    let timedOut = false;let outputTooLarge=false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, Math.max(1,timeoutMs-(Date.now()-startedAt)));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > MAX_IPC_BYTES){outputTooLarge=true;child.kill('SIGKILL');}
    });
    child.stderr.on('data', chunk => { stderrBytes += chunk.length; });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error('result_agent_timeout'));
        return;
      }
      if(outputTooLarge){reject(new Error('result_agent_ipc_response_too_large'));return;}
      let response;
      try { response = JSON.parse(stdout.trim()); } catch { reject(new Error('result_agent_ipc_invalid_response')); return; }
      if (code !== 0 || !response?.ok) {
        const error = new Error(typeof response?.error === 'string' ? response.error : 'result_agent_worker_failed');
        if (response?.audit && typeof response.audit === 'object' && !Array.isArray(response.audit)) {
          error.resultAgentAudit = response.audit;
        }
        reject(error);
        return;
      }
      if (!Number.isSafeInteger(response.agentPid) || response.agentPid === process.pid || stderrBytes > 0) {
        reject(new Error('result_agent_process_isolation_failed'));
        return;
      }
      if (response.exceptionHostname) options.onTestExceptionUsed?.(response.exceptionHostname);
      resolve(response.result);
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(body);
  });
    result.audit={...result.audit,...transferMetadata};
    completed = true;
    return result;
  }catch(error){
    error.resultAgentAudit={...error.resultAgentAudit,...transferMetadata};
    throw error;
  }finally{
    transfer?.cleanup();
    cleanupResultTask(options.pluginHome, taskId, completed);
  }
}
