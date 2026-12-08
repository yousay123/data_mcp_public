import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask, UNREQUESTED_CHART_INSTRUCTION } from '../src/result-agent/native-cli.js';
import { runIsolatedResultAgent } from '../src/mcp/result-agent-client.js';
import { canonicalContext } from './test-result-context-fixture.mjs';
import { claudeTestRuntime } from './claude-test-runtime.mjs';

// Real Claude Code + real OS sandbox. Only the model HTTP server is fake;
// tools execute normally over synthetic task-local data. No external model,
// user credentials, production data or delivery endpoint is involved.
const root = mkdtempSync(join(tmpdir(), 'data-mcp-claude-test-'));
const outside = join(root, 'host-secret.txt');
writeFileSync(outside, 'HOST_ONLY_SYNTHETIC_SECRET');
const payloads = [];
let scenario = 'files', hostCalls = 0;
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  if (req.url === '/tokenize') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"count":500,"max_model_len":262144}'); return; }
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer SYNTHETIC_PARENT_KEY');
  const request = JSON.parse(raw); payloads.push(request);
  assert(request.messages.every((message, index) => message.role !== 'system' || index === 0), 'System message must be at the beginning.');
  assert.equal(request.model, 'claude-synthetic-private');
  assert.equal(request.stream, true);
  assert.equal(JSON.stringify(request.messages).includes(UNREQUESTED_CHART_INSTRUCTION), scenario !== 'files',
    'shared task guidance must reach the actual Claude CLI only without the chart output category');
  if (scenario === 'provider400') {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"System message must be at the beginning. SYNTHETIC_PRIVATE_ECHO"}}'); return;
  }
  assert(request.tools.some(tool => tool.function.name === 'Bash'));
  const count = request.messages.filter(message => message.role === 'tool').length;
  const previous = count > 0;
  let tool;
  if (scenario === 'files' && count === 0) tool = { name: 'Bash', arguments: JSON.stringify({ command: `python3 -c 'import json,pathlib,socket,os,struct,zlib; p=json.load(open("input.json")); assert p["rows"][0]["value"]=="1"; assert not os.environ.get("DATA_MCP_RESULT_MODEL_API_KEY");\ntry: pathlib.Path(${JSON.stringify(outside)}).read_text(); raise AssertionError("host read allowed")\nexcept PermissionError: pass\ntry: socket.create_connection(("127.0.0.1",${server.address().port}),timeout=1); raise AssertionError("host network allowed")\nexcept (PermissionError,OSError): pass\ntry: pathlib.Path("input.json").write_text("changed"); raise AssertionError("input write allowed")\nexcept PermissionError: pass\nchunk=lambda t,d:struct.pack(">I",len(d))+t+d+struct.pack(">I",zlib.crc32(t+d)); pathlib.Path("outputs/chart.png").write_bytes(b"\\x89PNG\\r\\n\\x1a\\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",1,1,8,2,0,0,0))+chunk(b"IDAT",zlib.compress(b"\\0\\xff\\0\\0"))+chunk(b"IEND",b"")); pathlib.Path("outputs/result.txt").write_text("synthetic-result"); pathlib.Path("reply.md").write_text("Synthetic content-file reply.")'`, description: 'Process synthetic input and verify task isolation' }) };
  if (scenario === 'files' && count === 1) tool = { name: 'Read', arguments: JSON.stringify({ file_path: 'outputs/chart.png' }) };
  if (scenario === 'files' && count === 2) tool = { name: 'Bash', arguments: JSON.stringify({ command: 'printf synthetic-observation', description: 'Continue after viewing the image' }) };
  if (scenario === 'host' && count === 0) tool = { name: request.tools.find(tool => tool.function.name.endsWith('lark_cli')).function.name,
    arguments: JSON.stringify({ args: ['--help'] }) };
  const observation = 'Observed the synthetic red pixel.';
  const delta = tool ? { ...(scenario === 'files' && count === 2 ? { content: observation } : {}),
    tool_calls: [{ index: 0, id: `synthetic_tool_${count}`, type: 'function', function: tool }] } : { content: 'Synthetic analysis complete.' };
  if (previous) assert(!JSON.stringify(request).includes('HOST_ONLY_SYNTHETIC_SECRET'));
  if (scenario === 'files' && count === 2) assert(request.messages.some(message => Array.isArray(message.content)
    && message.content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,'))));
  if (scenario === 'files' && count === 3) {
    assert(!request.messages.some(message => Array.isArray(message.content)
      && message.content.some(part => part.type === 'image_url')), 'viewed images must not repeat in later requests');
    assert(JSON.stringify(request.messages).includes(observation), 'the model observation remains in history');
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = data => res.write(`data: ${JSON.stringify(data)}\n\n`);
  chunk({ choices: [{ index: 0, delta, finish_reason: null }] });
  chunk({ choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] });
  chunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } });
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const taskId = randomUUID();
  const values = claudeTestRuntime();
  const result = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId,
    config: { endpoint: new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`), model: 'claude-synthetic-private', apiKey: 'SYNTHETIC_PARENT_KEY', deadlineMs: Date.now() + 45000 },
    envelope: { manifest: { row_count: 2 }, rows: [{ value: '1' }, { value: '2' }] },
    question: 'Create the requested image and text file using ordinary tools.', outputs: ['document', 'chart'],
    runtimeConfig: { value: key => values[key] }, validateNarrative: text => assert.equal(text, 'Synthetic content-file reply.') });
  assert.equal(result.markdown, 'Synthetic content-file reply.');
  assert.equal(result.files.length, 2);
  assert.equal(readFileSync(result.files.find(file => file.filename === 'result.txt').path, 'utf8'), 'synthetic-result');
  assert.equal(readFileSync(result.files.find(file => file.filename === 'chart.png').path).subarray(1, 4).toString(), 'PNG');
  assert.equal(result.audit.messageSource, 'file');
  assert.equal(payloads.length, 4);
  assert.equal(result.audit.modelAttemptCount, 4);
  assert.equal(result.audit.nativeProviderImageDispatchedCount, 1);
  console.log('real Claude CLI: native Bash/Read image, isolated input/env/files/network, multimodal transport, content-file reply and immutable attachments passed');
  scenario = 'host'; payloads.length = 0;
  const host = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId: randomUUID(),
    config: { endpoint: new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`), model: 'claude-synthetic-private', apiKey: 'SYNTHETIC_PARENT_KEY', deadlineMs: Date.now() + 45000 },
    envelope: { manifest: { row_count: 1 }, rows: [{ value: '1' }] }, question: 'Consult the allowed host CLI help.', outputs: ['analysis'],
    runtimeConfig: { value: key => values[key] }, validateNarrative: text => assert.equal(text, 'Synthetic analysis complete.'),
    executeHostTool: async request => { hostCalls++; assert.deepEqual(request.args, ['--help']); return { exitCode: 0, stdout: 'Synthetic CLI help', effectsPossible: false }; } });
  assert.equal(host.markdown, 'Synthetic analysis complete.');
  assert.equal(hostCalls, 1); assert.equal(payloads.length, 2); assert.equal(host.audit.hostToolCallCount, 1);
  console.log('real Claude CLI: protected HTTP MCP, existing host-tool binding, direct reply and one execution passed');
  scenario = 'worker'; payloads.length = 0;
  const columns = [{ name: 'value', type: 'String' }];
  Object.assign(values, { DATA_MCP_RESULT_MODEL_ENDPOINT: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
    DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT: `http://127.0.0.1:${server.address().port}/tokenize`, DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS: '127.0.0.1',
    DATA_MCP_RESULT_MODEL: 'claude-synthetic-private', DATA_MCP_RESULT_MODEL_API_KEY: 'SYNTHETIC_PARENT_KEY', DATA_MCP_RESULT_MODEL_MAX_ATTEMPTS: '1' });
  const isolated = await runIsolatedResultAgent({ pluginHome: join(root, 'plugin'), timeoutMs: 45000,
    result: { status: 'success', datasource: 'tchouse-c', columns, rows: [{ value: '1' }], row_count: 1,
      truncated: false, truncation_uncertain: false, result_context: canonicalContext(columns) },
    question: 'Summarize the synthetic result.', requestedOutputs: ['analysis'], runtimeConfig: { value: key => values[key] } });
  assert.equal(isolated.markdown, 'Synthetic analysis complete.'); assert.equal(payloads.length, 1);
  console.log('real protected worker: Claude KIND/private config crosses host IPC, real capacity preflight and native processing passed');
  scenario = 'provider400'; payloads.length = 0;
  await assert.rejects(runIsolatedResultAgent({ pluginHome: join(root, 'plugin'), timeoutMs: 45000,
    result: { status: 'success', datasource: 'tchouse-c', columns, rows: [{ value: '1' }], row_count: 1,
      truncated: false, truncation_uncertain: false, result_context: canonicalContext(columns) },
    question: 'Summarize the synthetic result.', requestedOutputs: ['analysis'], runtimeConfig: { value: key => values[key] } }), error => {
      assert.equal(error.message, 'result_agent_http_400');
      assert.equal(error.resultAgentAudit?.httpStatus, 400);
      assert.equal(error.resultAgentAudit?.providerErrorCategory, 'invalid_parameter');
      assert(!JSON.stringify(error.resultAgentAudit).includes('SYNTHETIC_PRIVATE_ECHO')); return true;
    });
  assert.equal(payloads.length, 1);
  console.log('real protected worker: upstream 400 survives native CLI/worker as safe HTTP status and category, no provider echo or retry');
} finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); }
