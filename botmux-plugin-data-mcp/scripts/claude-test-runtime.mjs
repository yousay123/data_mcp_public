import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';

// Configure the same explicit Python entry as the production executor. On macOS
// /usr/bin/python3 can be a developer-tools launcher, so resolve sys.executable
// before entering the sandbox. Preserve an explicitly selected venv entry.
export function claudeTestRuntime(selectedPython = process.env.CLAUDE_TEST_PYTHON) {
  const runtime = JSON.parse(execFileSync(selectedPython || 'python3',
    ['-c', 'import json,sys; print(json.dumps(dict(executable=sys.executable,prefix=sys.prefix,base_prefix=sys.base_prefix)))'],
    { encoding: 'utf8', timeout: 30000 }));
  const python = selectedPython || runtime.executable;
  assert(isAbsolute(python), 'CLAUDE_TEST_PYTHON must be an absolute Python executable');
  const roots = JSON.parse(process.env.CLAUDE_TEST_READONLY_ROOTS || (process.platform === 'darwin' ? '["/opt/homebrew"]' : '[]'));
  return { DATA_MCP_RESULT_CLI_KIND: 'claude', DATA_MCP_RESULT_CLI_PYTHON: python,
    DATA_MCP_RESULT_CLI_READONLY_ROOTS: JSON.stringify([...new Set([...roots, runtime.prefix, runtime.base_prefix])]) };
}
