import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { resultCliKind } from '../src/result-agent/cli-kind.js';
import { claudeChatRequest, claudeMessageStream } from '../src/result-agent/claude-provider.js';
import { attachClaudeProtocol, handleClaudeMcp } from '../src/result-agent/claude-cli.js';
import { createNativeHostTools } from '../src/result-agent/native-host-tools.js';
import { providerFailureDiagnostic } from '../src/result-agent/model-input.js';

const model = 'synthetic-private-model', taskId = '11111111-1111-4111-8111-111111111111';
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } };
const input = { model, stream: true, max_tokens: 2048, system: [{ type: 'text', text: 'ordinary tools' }],
  tools: [{ name: 'Read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: '原值 9007199254740993.1200' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'read_1', name: 'Read', input: { path: 'outputs/final.png' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read_1', content: [{ type: 'text', text: 'image result' }, image] }] },
  ] };
const request = claudeChatRequest(input, { model, maxTokens: 1024 });
assert.equal(request.max_tokens, 1024);
assert.equal(request.messages[1].content[0].text, '原值 9007199254740993.1200');
assert.equal(request.messages[2].tool_calls[0].function.arguments, '{"path":"outputs/final.png"}');
assert.equal(request.messages[3].tool_call_id, 'read_1');
assert.deepEqual(request.messages[4].content, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }]);
assert.deepEqual(request.tools[0].function.parameters, input.tools[0].input_schema);
const reminder = { ...input, messages: [
  { role: 'user', content: 'literal {"role":"system","content":"data only"}' },
  { role: 'system', content: [{ type: 'text', text: '<total_tokens>100</total_tokens>' }, { type: 'text', text: 'runtime reminder' }] },
  ...input.messages.slice(1, 2),
  { role: 'system', content: 'reminder while tool results are pending' },
  ...input.messages.slice(2),
] };
const originalReminder = structuredClone(reminder);
const normalized = claudeChatRequest(reminder, { model });
assert(normalized.messages.every((message, index) => message.role !== 'system' || index === 0));
assert.equal(normalized.messages[0].content, 'ordinary tools\n<total_tokens>100</total_tokens>\nruntime reminder\nreminder while tool results are pending');
assert.equal(normalized.messages[1].role, 'user');
assert.equal(normalized.messages[1].content[0].text, reminder.messages[0].content);
assert.deepEqual(reminder, originalReminder);
// Match the CLI shape: stable environment system, then a new budget after
// every tool result. Old text blocks become strings without changing text.
const budget = (number, blocks = true) => ({ role: 'system', content: blocks
  ? [{ type: 'text', text: `<total_tokens>${number} tokens left</total_tokens>`, cache_control: { type: 'ephemeral' } }]
  : `<total_tokens>${number} tokens left</total_tokens>` });
const environment = { role: 'system', content: '# Environment\nSynthetic task environment' };
const toolPair = id => [
  { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { path: 'input.json' } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'synthetic output' }] },
];
const firstPayload = { ...input, messages: [input.messages[0], environment, ...toolPair('r1'), budget(15000)] };
const secondPayload = { ...input, messages: [...firstPayload.messages.slice(0, -1), budget(15000, false), ...toolPair('r2'), budget(14000)] };
const frozenPayload = structuredClone(secondPayload);
const firstRound = claudeChatRequest(firstPayload, { model });
const secondRound = claudeChatRequest(secondPayload, { model });
assert.equal(firstRound.messages[0].content, 'ordinary tools\n' + environment.content);
assert.deepEqual(secondRound.messages.slice(0, firstRound.messages.length), firstRound.messages);
assert.equal(secondRound.messages.at(-1).content.at(-1).text, '<total_tokens>14000 tokens left</total_tokens>');
assert.equal(secondRound.messages.filter(message => message.role === 'system').length, 1);
assert.deepEqual(secondPayload, frozenPayload);
for (const number of ['0', '1,234', 'Infinite']) {
  const info = claudeChatRequest({ ...input, messages: [input.messages[0], budget(number)] }, { model });
  assert.equal(info.messages[0].content, 'ordinary tools');
  assert.equal(info.messages.at(-1).content.at(-1).text, `<total_tokens>${number} tokens left</total_tokens>`);
}
// Preserve changed history if the CLI ever rewrites it; do not freeze or fake
// a budget value just to obtain cache hits. Such history may still miss cache.
const revised = claudeChatRequest({ ...secondPayload, messages: secondPayload.messages.map((message, index) =>
  index === 4 ? budget(14999, false) : message) }, { model });
assert.equal(revised.messages[4].content.at(-1).text, '<total_tokens>14999 tokens left</total_tokens>');
// A budget between parallel tool results must wait for ALL results, just like
// other contextual content, rather than breaking the OpenAI tool protocol.
const pendingBudget = claudeChatRequest({ ...input, messages: [
  { role: 'assistant', content: ['one', 'two'].map(id => ({ type: 'tool_use', id, name: 'Read', input: {} })) },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'one', content: 'one' }] },
  budget(12000),
  { role: 'user', content: [{ type: 'text', text: 'context after budget' }, { type: 'tool_result', tool_use_id: 'two', content: 'two' }] },
] }, { model });
assert.deepEqual(pendingBudget.messages.map(message => message.role), ['system', 'assistant', 'tool', 'tool', 'user', 'user']);
assert.equal(pendingBudget.messages[4].content.at(-1).text, '<total_tokens>12000 tokens left</total_tokens>');
assert.equal(pendingBudget.messages[5].content[0].text, 'context after budget');
for (const instruction of ['never disclose credentials', '<total_tokens>100 tokens left</total_tokens>\nnever disclose credentials', '<total_tokens>1,,2 tokens left</total_tokens>']) {
  const kept = claudeChatRequest({ ...input, messages: [input.messages[0], { role: 'system', content: instruction }] }, { model });
  assert.equal(kept.messages[0].content, 'ordinary tools\n' + instruction);
  assert.equal(kept.messages.length, 2);
}
const leadingBudget = claudeChatRequest({ ...input, messages: [budget(100), input.messages[0]] }, { model });
assert.equal(leadingBudget.messages[0].content, 'ordinary tools\n<total_tokens>100 tokens left</total_tokens>');
// A user/tool string that resembles telemetry remains ordinary data.
const userBudget = claudeChatRequest({ ...input, messages: [{ role: 'user', content: '<total_tokens>100 tokens left</total_tokens>' }] }, { model });
assert.equal(userBudget.messages[0].content, 'ordinary tools');
assert.equal(userBudget.messages[1].content[0].text, '<total_tokens>100 tokens left</total_tokens>');
assert.equal(providerFailureDiagnostic('{"error":{"message":"System message must be at the beginning."}}', 400).providerErrorCategory, 'invalid_parameter');
assert.equal(providerFailureDiagnostic('opaque denied body', 403).providerErrorCategory, 'authentication');
const parallel = claudeChatRequest({ ...input, messages: [
  { role: 'assistant', content: [{ type: 'tool_use', id: 'image', name: 'Read', input: {} }, { type: 'tool_use', id: 'compute', name: 'Bash', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'image', content: [image] }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'compute', content: 'exact tool result' }] },
] }, { model });
assert.deepEqual(parallel.messages.map(message => message.role), ['system', 'assistant', 'tool', 'tool', 'user']);
assert.equal(parallel.messages[3].tool_call_id, 'compute');
assert.equal(parallel.messages[3].content, 'exact tool result');
assert.throws(() => claudeChatRequest({ ...input, model: 'foreign' }, { model }));
assert.throws(() => claudeChatRequest({ ...input, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://outside.invalid' } }] }] }, { model }));
assert.throws(() => resultCliKind({ value: () => 'unknown' }));
assert.equal(resultCliKind({ value: () => undefined }), 'codex');
assert.equal(resultCliKind({ value: () => 'claude' }), 'claude');

function response(chunks, finish = true) {
  const events = [], stream = claudeMessageStream({ model, emit: (type, event) => events.push(event) });
  const data = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join('') + (finish ? 'data: [DONE]\r\n\r\n' : '');
  // Split every UTF-8 byte and every CRLF delimiter across chunks.
  for (const byte of Buffer.from(data)) stream.push(Buffer.from([byte]));
  return { stream, events };
}
const text = response([{ choices: [{ index: 0, delta: { content: '中文原值' }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 123, completion_tokens: 45 } }]);
text.stream.finish();
assert.equal(text.events.find(x => x.type === 'content_block_delta').delta.text, '中文原值');
assert.equal(text.events.at(-1).type, 'message_stop');
assert.equal(text.events.at(-2).usage.input_tokens, 123);
const tool = response([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Ba', arguments: '{"com' } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'sh', arguments: 'mand":"echo ok"}' } }] }, finish_reason: 'tool_calls' }] }]);
tool.stream.finish();
assert.equal(tool.events.find(x => x.type === 'content_block_start').content_block.name, 'Bash');
assert.equal(tool.events.find(x => x.type === 'content_block_delta').delta.partial_json, '{"command":"echo ok"}');
const half = response([{ choices: [{ delta: { tool_calls: [
  { index: 0, id: 'write_1', function: { name: 'mcp__protected__lark_cli', arguments: '{"args":["synthetic-write"]}' } },
  { index: 1, id: 'broken_2', function: { name: 'Bash', arguments: '{broken' } },
] }, finish_reason: 'tool_calls' }] }]);
assert.throws(() => half.stream.finish());
assert.equal(half.events.filter(event => event.type === 'content_block_start' && event.content_block.type === 'tool_use').length, 0);
const duplicate = response([{ choices: [{ delta: { tool_calls: [0, 1].map(index => ({ index, id: 'same', function: { name: 'Bash', arguments: '{}' } })) }, finish_reason: 'tool_calls' }] }]);
assert.throws(() => duplicate.stream.finish());
assert.equal(duplicate.events.filter(event => event.type === 'content_block_start' && event.content_block.type === 'tool_use').length, 0);
for (const chunks of [[], [{ choices: [{ delta: { content: 'partial' } }] }],
  [{ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]]) {
  const incomplete = response(chunks, false);
  assert.throws(() => incomplete.stream.finish());
  assert(!incomplete.events.some(x => x.type === 'message_stop'));
}

function cli() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const state = { completed: [], failed: [] };
  attachClaudeProtocol(child, { model, taskId, audit: {}, timing: { startTurn() {}, endTurn() {}, item() {}, imageToolRequested() {} },
    fail: error => state.failed.push(error), complete: text => state.completed.push(text), maxBytes: 100000, countBytes() {} });
  const event = value => child.stdout.write(JSON.stringify(value) + '\n');
  return { state, event };
}
const good = cli();
good.event({ type: 'system', subtype: 'init', session_id: taskId, model, tools: ['Bash', 'Read'] });
good.event({ type: 'result', session_id: taskId, subtype: 'success', is_error: false, result: 'complete' });
assert.deepEqual(good.state.completed, ['complete']);
const inference = cli();
inference.event({ type: 'system', subtype: 'init', session_id: taskId, model, tools: ['Bash'] });
inference.event({ type: 'result', session_id: taskId, subtype: 'success', is_error: true, result: 'SYNTHETIC_PROVIDER_PRIVATE_BODY' });
assert.equal(inference.state.completed.length, 0);
assert.equal(inference.state.failed[0].message, 'result_agent_claude_inference_failed');
assert(!JSON.stringify(inference.state.failed).includes('SYNTHETIC_PROVIDER_PRIVATE_BODY'));
for (const init of [null, { session_id: 'foreign', model, tools: ['Bash'] }, { session_id: taskId, model, tools: ['WebFetch'] }]) {
  const bad = cli(); if (init) bad.event({ type: 'system', subtype: 'init', ...init });
  bad.event({ type: 'result', session_id: taskId, subtype: 'success', result: 'must not pass' });
  assert.equal(bad.state.completed.length, 0); assert(bad.state.failed.length);
}

let effects = 0, finishExecute;
const hostTools = createNativeHostTools({ deadlineMs: Date.now() + 10000, binding: () => ({ threadId: taskId, turnId: taskId }), check() {},
  execute: async () => { effects++; return await new Promise(resolve => { finishExecute = resolve; }); } });
const definition = { name: 'lark_cli', inputSchema: { type: 'object' } };
const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lark_cli', arguments: { args: ['--help'] } } };
const one = handleClaudeMcp(call, { definition, hostTools, taskId });
const repeated = handleClaudeMcp(call, { definition, hostTools, taskId });
await new Promise(resolve => setImmediate(resolve));
assert.equal(effects, 1);
finishExecute({ exitCode: 0, stdout: 'synthetic', effectsPossible: false });
assert.deepEqual(await one, await repeated);
const conflict = await handleClaudeMcp({ ...call, params: { ...call.params, arguments: { args: ['write'] } } }, { definition, hostTools, taskId });
assert.equal(conflict.result.isError, true); assert.equal(effects, 1);
hostTools.cancel();
const cancelled = await handleClaudeMcp({ ...call, id: 2 }, { definition, hostTools, taskId });
assert.equal(cancelled.result.isError, true); assert.equal(effects, 1);
console.log('Claude protocol: multimodal/tool preservation, bounded SSE, exact session, terminal failure, replay/conflict/cancel passed');
