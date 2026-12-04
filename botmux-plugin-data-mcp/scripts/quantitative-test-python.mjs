import { claudeTestRuntime } from './claude-test-runtime.mjs';
// Service fixtures use DATA_MCP_TEST_PYTHON (pydantic). Result verification uses
// its own Python (matplotlib/Pillow); never select the service venv implicitly.
export function quantitativeTestPython(env = process.env) {
  return env.DATA_MCP_RESULT_TEST_PYTHON || env.CLAUDE_TEST_PYTHON || 'python3';
}

// Keep PATH fallback resolution in the native helper; passing a literal
// "python3" as an explicit venv entry would violate its absolute-path check.
export function quantitativeNativeTestRuntime(env = process.env) {
  const selected = quantitativeTestPython(env);
  return claudeTestRuntime(selected === 'python3' ? null : selected);
}
