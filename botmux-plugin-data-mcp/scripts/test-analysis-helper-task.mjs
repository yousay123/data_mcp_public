// Real native CLI + OS sandbox; only inference is synthetic. No business data.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';
import { claudeTestRuntime } from './claude-test-runtime.mjs';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const root = mkdtempSync(join(tmpdir(), 'optional-helper-task-'));
const parentPath = process.env.PATH, parentPythonPath = process.env.PYTHONPATH;
const helperRoot = fileURLToPath(new URL('../src/result-agent/python', import.meta.url));
const probe = `readonly-probe-${randomUUID()}`;
let fallback = false, calls = 0, runtime, toolFailed = false, providerRequests = [];
const cliKind = process.argv.includes('--codex') ? 'codex' : 'claude';
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const input = JSON.parse(raw); calls++; providerRequests.push(input);
  const prior = cliKind === 'claude' ? input.messages.findLast(message => message.role === 'tool')
    : input.input.findLast(item => item.type === 'function_call_output');
  // Execute examples taken from the actual provider request, not from source
  // text. This proves both CLI paths receive runnable API guidance.
  const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object'
    ? Object.values(value).flatMap(strings) : [];
  const examples = [...new Set([...strings(input).join('\n').matchAll(/```python\n([\s\S]*?)\n```/g)].map(match => match[1]))];
  const exampleCode = `from decimal import Decimal\nassert ${examples.length} == 4, 'helper examples missing from provider request'\n${examples.join('\n')}\nassert summary['totals']['amount'] == Decimal('10.00')\nassert summary['groups'][0]['shares_pct']['amount'] == Decimal('25.0000')\nassert figure['path'] or figure['skipped']\nassert '2.50' in text\nassert checks['warnings'] == []\n`;
  const code = fallback
    ? `import json,pathlib\ntry:\n import dm_analysis\n raise AssertionError('expected import failure')\nexcept ModuleNotFoundError:\n d=json.load(open('input.json')); total=sum(int(r['a']) for r in d['rows'])\npathlib.Path('outputs/result.txt').write_text(str(total));pathlib.Path('reply.md').write_text('Ordinary Python fallback completed.')`
    : exampleCode + `import dm_analysis as dm,json,pathlib,os\nd=json.load(open('input.json'));r=dm.summarize(d['rows'],['a']);assert r['totals']['a']==5\nassert dm.check(d['rows'],totals={'a':'5'})['warnings']==[]\ndm.record_custom('comparison')\nassert os.environ['PYTHONPATH']==str(pathlib.Path(dm.__file__).parent)\ntry:\n (pathlib.Path(dm.__file__).parent/${JSON.stringify(probe)}).write_text('must be denied')\n raise AssertionError('module directory was writable')\nexcept PermissionError:\n pass\npathlib.Path('outputs/result.txt').write_text(str(r['totals']['a']));pathlib.Path('reply.md').write_text('Optional helper completed.')`;
  const command = `${fallback ? 'PYTHONPATH=/nonexistent-helper-path ' : ''}${quote(runtime.DATA_MCP_RESULT_CLI_PYTHON)} -c ${quote(code)}`;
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
  const delta = prior ? { content: 'Complete.' } : { tool_calls: [{ index: 0, id: 'optional_helper', type: 'function', function: {
    name: 'Bash', arguments: JSON.stringify({ command, description: 'Synthetic local computation' }) } }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: prior ? 'stop' : 'tool_calls' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
});
try {
  runtime = claudeTestRuntime();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (fallback of [false, true]) {
    calls = 0; toolFailed = false; providerRequests = [];
    const result = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId: randomUUID(),
      config: { endpoint: new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`), model: 'claude-synthetic-private',
        maxAttempts: 1, deadlineMs: Date.now() + 40000 }, envelope: { manifest: { row_count: 2 }, rows: [{ a: '2' }, { a: 3 }] },
      question: 'Compute the synthetic total, using any suitable ordinary approach.', outputs: ['document'],
      runtimeConfig: { value: key => key === 'DATA_MCP_RESULT_CLI_KIND' ? cliKind : runtime[key] }, validateNarrative: text => assert.equal(text,
        fallback ? 'Ordinary Python fallback completed.' : 'Optional helper completed.') });
    assert.equal(readFileSync(result.files[0].path, 'utf8'), '5');
    assert.equal(calls, 2);
    if (cliKind === 'claude') {
      assert.deepEqual(providerRequests[1].messages.slice(0, providerRequests[0].messages.length), providerRequests[0].messages,
        'later provider requests must retain the already-converted conversation prefix');
    }
    assert.equal(toolFailed, false);
    if (!fallback) {
      assert.deepEqual(result.audit.analysisHelperUsage.functions, { summarize: 2, chart: 1, render_reply: 1, check: 2 });
      assert.deepEqual(result.audit.analysisHelperUsage.customSelfReported, { comparison: 1 });
    } else assert.deepEqual(result.audit.analysisHelperUsage.functions, {});
    assert.equal(existsSync(join(helperRoot, probe)), false);
    assert.equal(process.env.PATH, parentPath);
    assert.equal(process.env.PYTHONPATH, parentPythonPath);
  }
  console.log(cliKind + ' native task: provider-visible executable examples, optional helper import, readonly write rejection, child-only Python path, fixed telemetry and ordinary fallback after import failure passed');
} finally {
  // A failed readonly guard may create only this unique disposable probe.
  rmSync(join(helperRoot, probe), { force: true });
  server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
