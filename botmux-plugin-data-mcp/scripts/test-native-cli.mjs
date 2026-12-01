import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, chmodSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runNativeResultTask } from '../src/result-agent/native-cli.js';

const root = mkdtempSync(join(tmpdir(), 'native-cli-test-'));
chmodSync(root,0o755);
let calls = 0;let contentFile=false;const fileBody='Synthetic file body exact: 1 / 2';
const server = createServer((req, res) => {
  req.resume(); req.on('end', () => {
    const n = calls++;
    const item = n === 0
      ? { id: 'fc_synth', type: 'function_call', call_id: 'call_synth', name: 'exec_command', arguments: JSON.stringify({ cmd: "printf 'synthetic-result' > outputs/result.txt"+(contentFile?"; printf '"+fileBody+"' > reply.md":''), max_output_tokens: 100 }) }
      : { id: 'msg_synth', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic analysis complete.', annotations: [] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    send('response.created', { response: { id: `resp_${n}`, object: 'response', status: 'in_progress', output: [] } });
    send('response.output_item.added', { output_index: 0, item: { ...item, ...(n === 0 ? { arguments: '' } : { content: [] }) } });
    if (n === 0) send('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments });
    else send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'Synthetic analysis complete.' });
    send('response.output_item.done', { output_index: 0, item });
    send('response.completed', { response: { id: `resp_${n}`, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } } });
    res.end();
  });
});
await new Promise(yes => server.listen(0, '127.0.0.1', yes));
try {
 for(contentFile of [false,true]){
  calls=0;
  const result = await runNativeResultTask({
    pluginHome: root, taskId: contentFile?'11111111-1111-4111-8111-111111111112':'11111111-1111-4111-8111-111111111111',
    config: { endpoint: new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`), model: 'synthetic', deadlineMs: Date.now() + 20_000 },
    envelope: { manifest: { row_count: 2, columns: [{ name: 'value' }] }, rows: [{ value: '1' }, { value: '2' }] },
    question: 'Prepare an ordinary text attachment from this synthetic result.', outputs: ['document'],
    runtimeConfig: { value: key => key === 'DATA_MCP_RESULT_CLI_READONLY_ROOTS' ? '["/opt/homebrew"]' : undefined },
    validateNarrative: value => assert.equal(value, contentFile?fileBody:'Synthetic analysis complete.'),
  });
  assert.equal(result.markdown, contentFile?fileBody:'Synthetic analysis complete.');
  assert.equal(result.audit.messageSource,contentFile?'file':'model');
  assert.equal(result.files.length, 1);
  assert.equal(readFileSync(result.files[0].path, 'utf8'), 'synthetic-result');
  assert.equal(calls, 2);
  assert.equal(result.audit.modelAttemptCount, calls);
  assert.deepEqual(readdirSync(join(root, 'active-results-v1', 'native-tasks')), []);
  console.log('native CLI task passed: '+(contentFile?'content file, no retranscription':'direct model body'));
 }
} finally { server.closeAllConnections(); await new Promise(yes => server.close(yes)); rmSync(root, { recursive: true, force: true }); }
