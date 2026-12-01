import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { RESULT_TOOL_TIMEOUT_MS } from '../result-agent/execution-budget.js';

const tasks = new Map();
const TASK_ID = /^[a-f0-9-]{36}$/;
const GRACE_MS = 5 * 60_000;
function taskPath(pluginHome, taskId) {
  if (!TASK_ID.test(taskId || '')) throw new Error('result_agent_invalid_task');
  return join(pluginHome, 'active-results-v1', 'native-tasks', taskId);
}

/** Only scratch is deferred. Final immutable output snapshots live elsewhere. */
export function cleanupResultTask(pluginHome, taskId, deferred = false) {
  const path = taskPath(pluginHome, taskId);
  if (!deferred) { try { rmSync(path, { recursive: true, force: true }); } catch {} return; }
  if (tasks.has(path)) return;
  const work = rm(path, { recursive: true, force: true }).catch(() => {}).finally(() => tasks.delete(path));
  tasks.set(path, work);
}

/** Interrupted cleanup is recoverable by age, without retaining model workers. */
export function sweepStaleResultTasks(pluginHome, now = Date.now()) {
  const root = join(pluginHome, 'active-results-v1', 'native-tasks');
  try {
    const parent = lstatSync(root);
    if (!parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o077)
      || process.getuid && parent.uid !== process.getuid()) return;
    for (const name of readdirSync(root)) {
      if (!TASK_ID.test(name) || tasks.has(join(root, name))) continue;
      const stat = lstatSync(join(root, name));
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)
        || process.getuid && stat.uid !== process.getuid()) continue;
      // Ordinary tools can move mtime into the past OR future. Only trusted
      // filesystem change/creation time controls orphan retention.
      const changedAt = Math.max(stat.ctimeMs, stat.birthtimeMs || 0);
      if (!Number.isFinite(changedAt) || changedAt <= 0) continue;
      if (now - changedAt > RESULT_TOOL_TIMEOUT_MS + GRACE_MS) cleanupResultTask(pluginHome, name, true);
    }
  } catch { /* No scratch or an entry concurrently being reclaimed. */ }
}

export async function drainResultTaskCleanup() { await Promise.all([...tasks.values()]); }
