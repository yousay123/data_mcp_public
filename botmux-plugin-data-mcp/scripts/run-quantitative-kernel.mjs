import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { quantitativeNativeTestRuntime, quantitativeTestPython } from './quantitative-test-python.mjs';
assert.equal(quantitativeTestPython({DATA_MCP_TEST_PYTHON:'/service/python'}), 'python3');
assert.equal(quantitativeTestPython({DATA_MCP_TEST_PYTHON:'/service/python', DATA_MCP_RESULT_TEST_PYTHON:'/result/python', CLAUDE_TEST_PYTHON:'/native/python'}), '/result/python');
assert.equal(quantitativeTestPython({CLAUDE_TEST_PYTHON:'/native/python'}), '/native/python');
assert(isAbsolute(quantitativeNativeTestRuntime({DATA_MCP_TEST_PYTHON:'/service/unusable'}).DATA_MCP_RESULT_CLI_PYTHON));
const oldClaudePython = process.env.CLAUDE_TEST_PYTHON;
try {
  process.env.CLAUDE_TEST_PYTHON = '/unused/legacy-python';
  assert(isAbsolute(quantitativeNativeTestRuntime({DATA_MCP_RESULT_TEST_PYTHON:'python3', CLAUDE_TEST_PYTHON:'/unused/legacy-python'}).DATA_MCP_RESULT_CLI_PYTHON));
} finally {
  if (oldClaudePython === undefined) delete process.env.CLAUDE_TEST_PYTHON;
  else process.env.CLAUDE_TEST_PYTHON = oldClaudePython;
}
const child = spawnSync(quantitativeTestPython(), ['-B', fileURLToPath(new URL('./test-quantitative-kernel.py', import.meta.url))], {stdio:'inherit'});
if (child.error) throw child.error;
process.exit(child.status ?? 1);
