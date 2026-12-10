import { receiveResultTransfer } from '../mcp/result-transfer.js';
import { unlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { runInternalResultAgent } from './runtime.js';
import { disposeNativeResultTasks } from './native-cli.js';

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const pendingTools = new Map();
process.on('message', message => {
  if (message?.type !== 'protected_tool_result') return;
  const pending = pendingTools.get(message.id); if (!pending) return;
  pendingTools.delete(message.id); pending(message.result);
});
let handled = false,finished=false,stagedFiles=[];
const cleanupStaged=()=>{for(const item of stagedFiles)try{unlinkSync(item.path);}catch{}};
process.stdout.on('error',()=>{disposeNativeResultTasks();cleanupStaged();process.exit(1);});
// Parent lifetime is a lease. An orphan must not keep data or model calls alive.
if(process.channel)process.once('disconnect',()=>{if(!finished){disposeNativeResultTasks();cleanupStaged();process.exit(1);}});

input.on('line', async line => {
  if (handled || !line.trim()) return;
  handled = true;
  try {
    const request = JSON.parse(line);
    if(Object.hasOwn(request,'resultTransfer')&&Object.hasOwn(request,'result'))throw new Error('result_agent_worker_invalid_request');
    if(process.channel&&(!Number.isSafeInteger(request.parentPid)||request.parentPid!==process.ppid||!process.connected))throw new Error('result_agent_parent_disconnected');
    const values = request?.config;
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('result_agent_worker_invalid_request');
    let exceptionHostname;
    const result = await runInternalResultAgent({
      parentPid:process.channel?request.parentPid:undefined,deadlineMs: request.deadlineMs,
      cleanupDeadlineMs: request.cleanupDeadlineMs,
      taskId:request.taskId,
      numericVerification: request.numericVerification === true,
      trustedAppId: request.trustedAppId,
      trustedResourceUrls: request.trustedResourceUrls,
      modelCapacity:request.modelCapacity,
      executeHostTool: request.hostToolAvailable && process.connected ? async invocation => {
        const id = String(pendingTools.size) + '-' + Math.random().toString(36).slice(2);
        return await new Promise(resolve => {
          pendingTools.set(id, resolve);
          process.send({ type: 'protected_tool_request', id, ...invocation });
        });
      } : undefined,
      deferCleanup: true,
      result: request.resultTransfer ? receiveResultTransfer(request.resultTransfer,request.pluginHome) : request.result,
      resultRequirements: request.resultRequirements,
      question: request.question,
      requestedOutputs: request.requestedOutputs,
      analysisDetail: request.analysisDetail,
      pluginHome: request.pluginHome,
      runtimeConfig: { value: name => values[name] },
      onTestExceptionUsed: hostname => { exceptionHostname = hostname; },
    });
    stagedFiles=result.files??[];if(process.channel&&(process.ppid!==request.parentPid||!process.connected)){cleanupStaged();throw new Error('result_agent_parent_disconnected');}
    process.stdout.write(`${JSON.stringify({ ok: true, result, exceptionHostname, agentPid: process.pid })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : 'result_agent_worker_failed',
      audit: error instanceof Error ? error.resultAgentAudit : undefined,
      agentPid: process.pid,
    })}\n`);
  } finally {
    finished=true;input.close();if(process.connected)process.disconnect();
  }
});
