import { assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
// Real native CLI + OS sandbox; only inference is synthetic. No business data.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';
import { quantitativeNativeTestRuntime } from './quantitative-test-python.mjs';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const root = mkdtempSync(join(tmpdir(), 'numeric-task-'));
const parentPath = process.env.PATH, parentPythonPath = process.env.PYTHONPATH;
let partialCase = false, calls = 0, runtime, toolFailed = false, providerRequests = [];
const cliKind = process.argv.includes('--codex') ? 'codex' : 'claude';
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const input = JSON.parse(raw); calls++; providerRequests.push(input);
  const prior = cliKind === 'claude' ? input.messages.findLast(message => message.role === 'tool')
    : input.input.findLast(item => item.type === 'function_call_output');
  const candidate = {schema_version:1,markdown:'观察如下。\n{{fact:total}}\n{{table:rows}}\n{{chart:trend}}',
    facts:{total:{expression:{op:'sum',input:{op:'source'},column:'a'}}},
    tables:{rows:{expression:{op:'source'}}},charts:{trend:{expression:{op:'source'},x:'day',series:[{column:'a',kind:'line'}]}}};
  if(partialCase)candidate.markdown='错误数字 999.99 '+candidate.markdown;
  const code = `import pathlib,json,base64\npathlib.Path('reply.md').write_text(${JSON.stringify(JSON.stringify(candidate))})\nfrom PIL import Image\nImage.new('RGB',(2,2),'white').save('outputs/custom.png')`;
  const command = `${quote(runtime.DATA_MCP_RESULT_CLI_PYTHON)} -c ${quote(code)}`;
  if (prior && String(prior.content).startsWith('Tool execution failed:')) toolFailed = true;
  if (cliKind === 'codex') {
    const item = prior ? { id: 'synth_message', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Complete.', annotations: [] }] }
      : { id: 'synth_command', type: 'function_call', call_id: 'synth_call', name: 'exec_command', arguments: JSON.stringify({ cmd: command, max_output_tokens: 100 }) };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (type, body) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
    emit('response.created', { response: { id: `resp_${calls}`, object: 'response', status: 'in_progress', output: [] } });
    emit('response.output_item.added', { output_index: 0, item: { ...item, ...(prior ? { content: [] } : { arguments: '' }) } });
    if (prior) emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'Complete.' });
    else emit('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', { response: { id: `resp_${calls}`, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } } });
    res.end(); return;
  }
  const delta = prior ? { content: 'Complete.' } : { tool_calls: [{ index: 0, id: 'numeric_fixture', type: 'function', function: {
    name: 'Bash', arguments: JSON.stringify({ command, description: 'Synthetic local computation' }) } }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: prior ? 'stop' : 'tool_calls' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
});
try {
  runtime = quantitativeNativeTestRuntime();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (partialCase of [false, true]) {
    calls = 0; toolFailed = false; providerRequests = [];
    const result = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId: randomUUID(),
      config: { endpoint: new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`), model: 'claude-synthetic-private',
        maxAttempts: 1, deadlineMs: Date.now() + 70000 }, envelope: { manifest: { row_count: 2, columns:[{name:'a'},{name:'day'}] }, rows: [{ a: '2', day:'2001-01-01' }, { a: 3, day:'2001-01-02' }] },
      question: 'Compute the synthetic total, using any suitable ordinary approach.', outputs: ['document'],
      numericVerification: true, ...(partialCase ? {numericRepair:{codes:[]}} : {}),
      runtimeConfig: { value: key => key === 'DATA_MCP_RESULT_CLI_KIND' ? cliKind : runtime[key] }, validateNarrative: text => { assert(text.includes('观察如下。\n5')); assert(!text.includes('a 合计：')); assert(!text.includes('999')); } });
    assert.equal(result.files.length,1);
    assert.equal(result.audit.numericFacts,1);assert.equal(result.audit.numericTables,1);assert.equal(result.audit.numericCharts,1);
    assert.equal(result.audit.numericStatus,partialCase?'partial':'verified');assert.equal(result.audit.numericOmittedImages,1);
    assert(!result.markdown.includes('custom.png'));assert(result.markdown.includes('verified-trend.png'));
    assertQuantitativeSeal(result);
    assert.throws(()=>assertQuantitativeSeal({...result,markdown:result.markdown+'changed'}),/numeric_seal_changed/);
    const before=readFileSync(result.files[0].path);writeFileSync(result.files[0].path,'replaced');
    assert.throws(()=>assertQuantitativeSeal(result),/numeric_seal_changed/);writeFileSync(result.files[0].path,before);
    assert.equal(calls, 2);
    if (cliKind === 'claude') {
      assert.deepEqual(providerRequests[1].messages.slice(0, providerRequests[0].messages.length), providerRequests[0].messages,
        'later provider requests must retain the already-converted conversation prefix');
    }
    assert.equal(toolFailed, false);
    assert.equal(process.env.PATH, parentPath);
    assert.equal(process.env.PYTHONPATH, parentPythonPath);
  }
  console.log(cliKind + ' native task: program facts/tables/charts, partial delivery, unreferenced custom-image omission and immutable final seals passed');
} finally {
  server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
