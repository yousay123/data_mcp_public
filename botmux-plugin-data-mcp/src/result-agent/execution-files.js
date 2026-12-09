import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const program = fileURLToPath(new URL('./verification/execution_files.py', import.meta.url));
export function snapshotExecutionFiles({ temporaryFd, python, deadlineMs, rootFd, root }, previous, writtenPaths) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) throw new Error('result_agent_timeout');
  return JSON.parse(execFileSync(python, ['-E', '-s', '-B', program], {
    input: JSON.stringify({ previous, written_paths: writtenPaths, root }), encoding: 'utf8', maxBuffer: 24 * 1024 * 1024,
    timeout: Math.min(1000, remaining), killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'pipe', temporaryFd, ...(rootFd === undefined ? [] : [rootFd])],
    env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8' },
  }));
}
