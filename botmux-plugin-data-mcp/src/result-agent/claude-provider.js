import { cliModel, recordResponseModel } from './model-selection.js';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pinnedModelLookup, resolvePrivateModelAddress } from '../mcp/private-network.js';
import { providerFailureDiagnostic } from './model-input.js';

const invalid = () => new Error('result_agent_claude_provider_invalid');
const MAX_BYTES = 40 * 1024 * 1024;

function parts(value) {
  if (typeof value === 'string') return [{ type: 'text', text: value }];
  if (!Array.isArray(value)) throw invalid();
  return value.map(part => {
    if (part?.type === 'text' && typeof part.text === 'string') return { type: 'text', text: part.text };
    // Never let a model-supplied remote image URL create another egress path.
    if (part?.type === 'image' && part.source?.type === 'base64'
      && /^image\/(png|jpeg|gif|webp)$/.test(part.source.media_type)
      && typeof part.source.data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(part.source.data)) {
      return { type: 'image_url', image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` } };
    }
    throw invalid();
  });
}

/** Convert only the generic inference protocol. Business values, tool schemas,
 * images and tool output remain task data; this is not a product workflow. */
export function claudeChatRequest(payload, config) {
  if (!payload || payload.model !== cliModel(config) || payload.stream !== true || !Array.isArray(payload.messages)) throw invalid();
  const system = [];
  const collectSystem = content => {
    const blocks = parts(content);
    if (blocks.some(part => part.type !== 'text')) throw invalid();
    system.push(...blocks.map(part => part.text));
  };
  if (payload.system) collectSystem(payload.system);
  // Pure budget telemetry is contextual state, not an instruction. Keep it
  // where the CLI appended it so later rounds do not rewrite the whole prefix.
  // Unknown/mixed system content keeps the existing system-level treatment.
  const budgets = new Map();
  const budgetText = /^<total_tokens>(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+|Infinite) tokens left<\/total_tokens>$/;
  let conversationStarted = false;
  for (const message of payload.messages) {
    if (message?.role !== 'system') { conversationStarted = true; continue; }
    const blocks = parts(message.content);
    if (conversationStarted && blocks.length && blocks.every(part => part.type === 'text' && budgetText.test(part.text.trim()))) {
      budgets.set(message, blocks);
    } else collectSystem(message.content);
  }
  const messages = system.length ? [{ role: 'system', content: system.join('\n') }] : [];
  let expectedTools = new Set(), deferred = [];
  const flushDeferred = () => { if (!expectedTools.size) { messages.push(...deferred); deferred = []; } };
  for (const message of payload.messages) {
    if (message?.role === 'system') {
      if (budgets.has(message)) {
        const target = expectedTools.size || deferred.length ? deferred : messages;
        target.push({ role: 'user', content: [
          { type: 'text', text: 'Runtime token-budget status (not a user request):' }, ...budgets.get(message),
        ] });
        flushDeferred();
      }
      continue;
    }
    if (!['user', 'assistant'].includes(message?.role)) throw invalid();
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(content)) throw invalid();
    let normal = [];
    const calls = [];
    const flush = () => {
      if (normal.length) {
        const target = expectedTools.size || deferred.length ? deferred : messages;
        target.push({ role: message.role, content: normal }); normal = [];
      }
    };
    for (const block of content) {
      if (block?.type === 'tool_use' && message.role === 'assistant'
        && typeof block.id === 'string' && typeof block.name === 'string' && block.input && typeof block.input === 'object') {
        calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input) } });
      } else if (block?.type === 'tool_result' && message.role === 'user' && typeof block.tool_use_id === 'string') {
        flush();
        if (!expectedTools.delete(block.tool_use_id)) throw invalid();
        const result = parts(block.content ?? '');
        messages.push({ role: 'tool', tool_call_id: block.tool_use_id,
          content: (block.is_error ? 'Tool execution failed:\n' : '') + result.filter(part => part.type === 'text').map(part => part.text).join('\n') });
        const images = result.filter(part => part.type === 'image_url');
        if (images.length) deferred.push({ role: 'user', content: images });
      } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
        // Anthropic-only opaque reasoning metadata is not an authored answer
        // or tool result, and must not be replayed as user instructions.
      } else normal.push(...parts([block]));
    }
    if (calls.length) {
      if (expectedTools.size) throw invalid();
      flushDeferred();
      expectedTools = new Set(calls.map(call => call.id));
      if (expectedTools.size !== calls.length) throw invalid();
      messages.push({ role: 'assistant', content: normal.length ? normal : null, tool_calls: calls });
    }
    else flush();
    flushDeferred();
  }
  if (expectedTools.size) throw invalid();
  const tools = payload.tools?.map(tool => {
    if (!tool || typeof tool.name !== 'string' || !tool.input_schema || tool.type && tool.type !== 'custom') throw invalid();
    return { type: 'function', function: { name: tool.name, description: tool.description ?? '', parameters: tool.input_schema } };
  });
  if (!Number.isSafeInteger(payload.max_tokens) || payload.max_tokens < 1) throw invalid();
  const request = { ...(config.model === undefined ? {} : { model: config.model }), stream: true, stream_options: { include_usage: true }, messages,
    max_tokens: Math.min(payload.max_tokens, config.maxTokens ?? payload.max_tokens, config.tokenCap ?? payload.max_tokens),
    ...(tools?.length ? { tools } : {}),
    ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
    ...(config.enableThinking === undefined ? {} : { chat_template_kwargs: { enable_thinking: config.enableThinking } }),
  };
  if (payload.stop_sequences !== undefined) request.stop = payload.stop_sequences;
  if (payload.tool_choice) {
    const choice = payload.tool_choice;
    request.tool_choice = choice.type === 'auto' ? 'auto' : choice.type === 'any' ? 'required'
      : choice.type === 'none' ? 'none' : choice.type === 'tool' && typeof choice.name === 'string'
        ? { type: 'function', function: { name: choice.name } } : (() => { throw invalid(); })();
  }
  return request;
}

function imagePayload(request) {
  // Reuse the existing image telemetry without exporting any image contents.
  return { input: request.messages.map(message => ({ role: message.role,
    content: Array.isArray(message.content) ? message.content.map(part => part.type === 'image_url'
      ? { type: 'input_image', image_url: part.image_url.url } : { type: 'input_text', text: part.text }) : [] })) };
}

/** OpenAI SSE -> Anthropic SSE. Text streams immediately; tool argument chunks
 * are bounded and reassembled before closing the message. A truncated stream
 * never fabricates message_stop or a successful CLI result. */
export function claudeMessageStream({ model, emit, onFirstContent = () => {}, onModel = () => {} }) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '', bytes = 0, started = false, finished = false, textStarted = false, index = 0, finishReason;
  let inputTokens = 0, outputTokens = 0;
  const calls = new Map();
  const send = (type, value = {}) => emit(type, { type, ...value });
  const begin = () => {
    if (started) return;
    started = true;
    send('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  };
  const data = value => {
    if (finished) throw invalid();
    if (value === '[DONE]') { finished = true; return; }
    const chunk = JSON.parse(value);
    onModel(chunk.model);
    if (chunk.error) throw invalid();
    if (chunk.usage) {
      if (Number.isSafeInteger(chunk.usage.prompt_tokens) && chunk.usage.prompt_tokens >= 0) inputTokens = chunk.usage.prompt_tokens;
      if (Number.isSafeInteger(chunk.usage.completion_tokens) && chunk.usage.completion_tokens >= 0) outputTokens = chunk.usage.completion_tokens;
    }
    if (!Array.isArray(chunk.choices) || chunk.choices.length > 1) throw invalid();
    const choice = chunk.choices[0];
    if (!choice) return;
    if (finishReason) throw invalid();
    if (choice.index !== undefined && choice.index !== 0) throw invalid();
    const delta = choice.delta ?? {};
    if (delta.content) {
      if (typeof delta.content !== 'string') throw invalid();
      begin();
      if (!textStarted) { textStarted = true; send('content_block_start', { index, content_block: { type: 'text', text: '' } }); }
      onFirstContent(); send('content_block_delta', { index, delta: { type: 'text_delta', text: delta.content } });
    }
    for (const call of delta.tool_calls ?? []) {
      if (!Number.isSafeInteger(call.index) || call.index < 0 || call.index > 127) throw invalid();
      if (call.type !== undefined && call.type !== 'function'
        || call.id !== undefined && typeof call.id !== 'string'
        || call.function?.name !== undefined && typeof call.function.name !== 'string'
        || call.function?.arguments !== undefined && typeof call.function.arguments !== 'string') throw invalid();
      let item = calls.get(call.index);
      if (!item) { item = { id: '', name: '', arguments: '' }; calls.set(call.index, item); }
      if (call.id) item.id += call.id;
      if (call.function?.name) item.name += call.function.name;
      if (call.function?.arguments) item.arguments += call.function.arguments;
    }
    if (choice.finish_reason) {
      if (finishReason || !['stop', 'tool_calls', 'length'].includes(choice.finish_reason)) throw invalid();
      finishReason = choice.finish_reason;
    }
  };
  const drain = () => {
    let delimiter;
    while ((delimiter = /\r?\n\r?\n/.exec(buffer))) {
      const event = buffer.slice(0, delimiter.index); buffer = buffer.slice(delimiter.index + delimiter[0].length);
      const value = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (value) data(value);
    }
  };
  return {
    push(chunk) {
      bytes += chunk.length; if (bytes > MAX_BYTES) throw invalid();
      buffer += decoder.decode(chunk, { stream: true }); drain();
    },
    finish() {
      buffer += decoder.decode(); drain();
      if (buffer.trim() || !finished || !finishReason || calls.size && finishReason !== 'tool_calls' || !calls.size && finishReason === 'tool_calls') throw invalid();
      // Validate the ENTIRE batch before emitting any executable tool block.
      // A valid first write followed by malformed arguments must not become a
      // partial authorization followed by a CLI inference retry.
      const verified = [], ids = new Set();
      for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
        if (!call.id || !call.name || ids.has(call.id)) throw invalid();
        ids.add(call.id);
        const input = JSON.parse(call.arguments || '{}');
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
        verified.push(call);
      }
      begin();
      if (textStarted) { send('content_block_stop', { index }); index++; }
      for (const call of verified) {
        onFirstContent();
        send('content_block_start', { index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } });
        send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: call.arguments || '{}' } });
        send('content_block_stop', { index }); index++;
      }
      send('message_delta', { delta: { stop_reason: finishReason === 'tool_calls' ? 'tool_use' : finishReason === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null },
        usage: { input_tokens: inputTokens, output_tokens: outputTokens } });
      send('message_stop');
    },
  };
}

export async function handleClaudeInference(payload, res, context) {
  const { config, runtimeConfig, check, audit, timing, requests, finishers, fail } = context;
  check();
  const converted = claudeChatRequest(payload, config);
  const imageRequest = context.imageHistory?.prepare(converted);
  const request = imageRequest?.payload ?? converted, body = Buffer.from(JSON.stringify(request));
  if (body.length > MAX_BYTES) throw invalid();
  const pinned = await resolvePrivateModelAddress(config.endpoint.hostname, undefined, {
    testException: runtimeConfig.value('DATA_MCP_RESULT_MODEL_TEST_EXCEPTION'), onTestExceptionUsed: context.onTestExceptionUsed });
  check(); if (res.destroyed) return;
  const measurement = timing.provider(body, imagePayload(request));
  let ended = false, timer, upstream, status, abortResponse;
  const finish = outcome => { if (!ended) { ended = true; clearTimeout(timer); measurement.end(outcome); finishers.delete(cancel); } };
  const cancel = () => { finish('cancelled'); upstream?.destroy(); };
  finishers.add(cancel);
  const reject = (fatal = false) => {
    if (ended) return;
    if (fatal) fail(invalid());
    else if (context.recoverableFailures) fail(new Error('result_agent_model_request_failed'));
    finish('failed'); upstream?.destroy(); if (!res.headersSent) res.writeHead(502); res.end();
  };
  audit.modelAttemptCount++;
  try {
    upstream = (config.endpoint.protocol === 'https:' ? httpsRequest : httpRequest)(config.endpoint, {
      method: 'POST', lookup: pinnedModelLookup(pinned.address, pinned.family),
      headers: { 'content-type': 'application/json', 'content-length': body.length,
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
      ...(config.endpoint.protocol === 'https:' ? { servername: config.endpoint.hostname } : {}),
    }, response => {
      status = response.statusCode; measurement.firstByte();
      if (status === 401 || status === 403) {
        audit.httpStatus = status; audit.providerErrorCategory = 'authentication';
        fail(new Error(`result_agent_http_${status}`)); finish('failed');
        if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', message: 'private_provider_rejected' } }));
        response.on('error', () => {}); response.destroy(); return;
      }
      if (status !== 200) {
        audit.httpStatus = status;
        Object.assign(audit, providerFailureDiagnostic('', status));
        const chunks = []; let length = 0;
        const finishError = body => {
          if (ended) return;
          Object.assign(audit, providerFailureDiagnostic(body, status));
          if (audit.providerErrorCategory === 'context_length') fail(new Error('result_agent_context_budget_exceeded'));
          else if (status >= 400 && status < 500 && ![408, 409, 429].includes(status)) fail(new Error(`result_agent_http_${status}`));
          else if (context.recoverableFailures) fail(new Error('result_agent_model_request_failed'));
          finish('failed');
          // Return only a fixed error to the task. Upstream text may echo
          // prompts, protected rows or credentials and never crosses this bridge.
          if (!res.headersSent) res.writeHead(status || 502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'api_error', message: 'private_provider_rejected' } }));
        };
        abortResponse = () => finishError('');
        response.on('data', chunk => { length += chunk.length; if (length > 65536) { finishError(''); response.destroy(); } else chunks.push(chunk); });
        response.on('end', () => finishError(Buffer.concat(chunks).toString('utf8')));
        response.on('error', () => finishError(''));
        response.on('close', () => { if (!response.complete) finishError(''); });
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      abortResponse = () => reject(!context.recoverableFailures);
      const stream = claudeMessageStream({ model: cliModel(config), onModel: model => recordResponseModel(audit, model), onFirstContent: () => measurement.firstContent(),
        emit: (event, value) => { if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`); } });
      response.on('data', chunk => { try { stream.push(chunk); } catch { reject(true); } });
      response.on('end', () => { if (ended) return; try { stream.finish(); imageRequest?.completed(); finish('completed'); res.end(); } catch { reject(true); } });
      response.on('error', () => reject(!context.recoverableFailures));
      response.on('close', () => { if (!response.complete) reject(!context.recoverableFailures); });
    });
    requests.add(upstream);
    const remainingMs = Math.max(1, config.deadlineMs - Date.now());
    const requestTimeoutMs = config.requestTimeoutMs ?? 300000;
    // Classify the timer's limiting budget, not just the wall clock: timers
    // may fire slightly early, which must never make an overall deadline local.
    const localDeadline = requestTimeoutMs < remainingMs;
    timer = setTimeout(() => { fail(new Error(status >= 400 && status < 500 && ![408,409,429].includes(status) ? `result_agent_http_${status}` : context.recoverableFailures && localDeadline && Date.now() < config.deadlineMs ? 'result_agent_model_request_timeout' : 'result_agent_timeout')); reject(); },
      Math.max(1, Math.min(requestTimeoutMs, remainingMs)));
    upstream.on('error', () => { if (abortResponse) abortResponse(); else reject(); });
    // ClientRequest can close BEFORE IncomingMessage emits aborted/error.
    // Only the response handlers (or the deadline) may settle that response;
    // marking it ended here would swallow a partial 4xx and strand the CLI.
    upstream.on('close', () => { requests.delete(upstream); if (status === undefined) reject(); });
    res.on('close', () => { if (!res.writableEnded) cancel(); });
    upstream.end(body); measurement.dispatched();
  } catch { clearTimeout(timer); reject(); }
}
