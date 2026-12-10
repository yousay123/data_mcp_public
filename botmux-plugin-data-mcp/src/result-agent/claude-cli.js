import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { delimiter, dirname, isAbsolute } from 'node:path';
import { claudeSandbox } from './claude-sandbox.js';

const BUILTIN_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep'];

export function claudeLaunch({ binary, env, root, inputPath, readonlyRoots, port, model, instructions, taskId, hostTool, maxTokens, maxAttempts, contextLimitTokens, python }) {
  // A machine policy may add hooks, credentials or tools. Do not silently
  // override it or claim this task-private profile enforces those requirements.
  if (['/etc/claude-code/managed-settings.json', '/Library/Application Support/ClaudeCode/managed-settings.json'].some(existsSync)) {
    throw new Error('result_agent_claude_managed_policy_unsupported');
  }
  const base = `http://127.0.0.1:${port}`;
  const mcp = hostTool ? { mcpServers: { protected: { type: 'http', url: `${base}/mcp`, headers: { Authorization: `Bearer ${env.RESULT_TASK_KEY}` } } } } : { mcpServers: {} };
  const args = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', model, '--session-id', taskId, '--system-prompt', instructions,
    '--tools', BUILTIN_TOOLS.join(','), '--permission-mode', 'bypassPermissions',
    '--setting-sources', '', '--strict-mcp-config', '--mcp-config', JSON.stringify(mcp),
    '--no-session-persistence', '--disable-slash-commands', '--settings', '{"disableAllHooks":true}'];
  const isolated = { ...env, CLAUDE_CONFIG_DIR: `${root}/home/.claude`,
    CLAUDE_CODE_TMPDIR: env.TMPDIR,
    ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: env.RESULT_TASK_KEY,
    ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_MAX_RETRIES: String(Math.max(0, (maxAttempts ?? 1) - 1)),
    ...(Number.isSafeInteger(contextLimitTokens) && contextLimitTokens > 0 ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextLimitTokens) } : {}),
    ...(maxTokens ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) } : {}),
  };
  const launch = claudeSandbox({ binary, args, env: isolated, root, inputPath, readonlyRoots, port });
  if (typeof python === 'string' && isAbsolute(python)) {
    // Preserve the configured venv entry rather than realpath'ing its Python
    // symlink to the base interpreter: venv discovery depends on this path.
    // Resolve the CLI before this change, so Python selection cannot silently
    // change which Claude binary the host selected. No filesystem grant added.
    const pythonDirectory = dirname(python);
    launch.env.PATH = [pythonDirectory, ...(env.PATH || '/usr/bin:/bin').split(delimiter)
      .filter(path => path !== pythonDirectory)].join(delimiter);
  }
  return launch;
}

/** Only protocol/lifecycle handling differs; input, analysis instructions,
 * immutable output snapshots and delivery remain in the shared native task. */
export function attachClaudeProtocol(child, { model, taskId, timing, audit, fail, complete, executionSources, maxBytes, countBytes }) {
  let initialized = false, terminal = false;
  const tools = new Map();
  const lines = createInterface({ input: child.stdout });
  child.stdout.on('data', countBytes);
  const reject = () => fail(new Error('result_agent_claude_protocol_invalid'));
  lines.on('line', line => {
    if (terminal) return;
    try {
      if (Buffer.byteLength(line) > maxBytes) throw new Error();
      const event = JSON.parse(line);
      if (event.type === 'system' && event.subtype === 'init') {
        if (initialized || event.session_id !== taskId || event.model !== model || !Array.isArray(event.tools)
          || event.tools.some(tool => !BUILTIN_TOOLS.includes(tool) && tool !== 'mcp__protected__lark_cli')) throw new Error();
        initialized = true; timing.startTurn();
      }
      if (event.type === 'control_request') {
        child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id,
          error: 'interactive_request_unavailable' } }) + '\n');
      }
      if (event.type === 'assistant') {
        if (!initialized || event.session_id !== taskId) throw new Error();
        for (const block of event.message?.content ?? []) if (block.type === 'tool_use') {
          if (!BUILTIN_TOOLS.includes(block.name) && block.name !== 'mcp__protected__lark_cli') throw new Error();
          const type = block.name === 'Bash' ? 'commandExecution' : ['Write', 'Edit'].includes(block.name) ? 'fileChange' : 'mcpToolCall';
          const item = { id: block.id, type, command: block.input?.command, filePath: block.input?.file_path, cwd: process.cwd() };
          tools.set(block.id, item); timing.item('item/started', item);
          if (type === 'commandExecution') executionSources?.start(block.id, item.command);
          if (type === 'fileChange') executionSources?.fileChange(block.id, 'start', [item.filePath]);
          if (block.name === 'Read' && /\.(png|jpg|jpeg|gif|webp)$/i.test(block.input?.file_path ?? '')) timing.imageToolRequested(block.id);
        }
      }
      if (event.type === 'user' && event.message?.role === 'user') {
        for (const block of event.message.content ?? []) if (block.type === 'tool_result') {
          const item = tools.get(block.tool_use_id);
          if (item) {
            if (event.session_id !== taskId) throw new Error();
            if (item.type === 'commandExecution') {
              // Generic tool-result prose may contain timing/exit metadata.
              // Only the CLI's structured stdout field grants numeric evidence.
              const output = typeof event.tool_use_result?.stdout === 'string' ? event.tool_use_result.stdout : undefined;
              const stderr = event.tool_use_result?.stderr;
              let exitCode = event.tool_use_result?.exit_code, diagnosticOutput;
              if (block.is_error) {
                // Failure prose is private diagnostic output, never numeric evidence.
                const text = typeof event.tool_use_result === 'string' ? event.tool_use_result
                  : typeof block.content === 'string' ? block.content
                  : Array.isArray(block.content) ? block.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : undefined;
                diagnosticOutput = text;
                const code = /^(?:Error: )?Exit code:?[ \t]+(-?[0-9]+)[ \t]*(?=\r?\n|$)/u.exec(text ?? '');
                if (!Number.isSafeInteger(exitCode) && code && Number.isSafeInteger(Number(code[1]))) exitCode = Number(code[1]);
              }
              executionSources?.complete(block.tool_use_id, { success: !block.is_error, output, outputComplete: output !== undefined, stderr, exitCode, diagnosticOutput });
            }
            if (item.type === 'fileChange') executionSources?.fileChange(block.tool_use_id, 'complete', [item.filePath]);
            timing.item('item/completed', { ...item, status: block.is_error ? 'failed' : 'completed' }); tools.delete(block.tool_use_id);
          }
        }
      }
      if (event.type === 'result') {
        if (!initialized || event.session_id !== taskId) throw new Error();
        if (event.is_error || event.subtype !== 'success') {
          terminal = true; timing.endTurn(); fail(new Error('result_agent_claude_inference_failed')); return;
        }
        if (typeof event.result !== 'string') throw new Error();
        terminal = true; timing.endTurn();
        const usage = event.usage;
        if (Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0) audit.promptTokens = usage.input_tokens;
        if (Number.isSafeInteger(usage?.output_tokens) && usage.output_tokens >= 0) audit.completionTokens = usage.output_tokens;
        if (Number.isSafeInteger(usage?.cache_read_input_tokens) && usage.cache_read_input_tokens >= 0) audit.cachedPromptTokens = usage.cache_read_input_tokens;
        complete(event.result);
      }
    } catch { terminal = true; reject(); }
  });
  return {
    begin(text) { child.stdin.write(JSON.stringify({ type: 'user', session_id: taskId, message: { role: 'user', content: text } }) + '\n'); },
  };
}

export async function handleClaudeMcp(message, { definition, hostTools, taskId }) {
  const result = value => ({ jsonrpc: '2.0', id: message.id, result: value });
  if (message.jsonrpc !== '2.0' || !definition) throw new Error('result_agent_claude_mcp_invalid');
  if (message.method === 'initialize') return result({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'protected-result-tools', version: '1' } });
  if (message.id === undefined && message.method === 'notifications/initialized') return null;
  if (message.method === 'tools/list') return result({ tools: [{ name: definition.name, description: definition.description, inputSchema: definition.inputSchema }] });
  if (message.method === 'ping') return result({});
  if (message.method !== 'tools/call' || message.params?.name !== 'lark_cli' || !['number', 'string'].includes(typeof message.id)) throw new Error('result_agent_claude_mcp_invalid');
  const answer = await hostTools.handle({ threadId: taskId, turnId: taskId, tool: 'lark_cli', callId: `claude-mcp-${message.id}`, arguments: message.params.arguments });
  return result({ isError: !answer.success, content: answer.contentItems.map(item => ({ type: 'text', text: item.text })) });
}
