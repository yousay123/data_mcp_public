// TEST-only local diagnostics; raw records never join the evidence/audit payload.
import { execFileSync } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quantitativePolicyEnabled } from './quantitative-verification.js';
const program = fileURLToPath(new URL('../result-agent/verification/task_diagnostics.py', import.meta.url));
const timers = new Map();
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FIELD_BYTES = 64 * 1024;

export function taskDiagnosticsEnabled(options) {
  return quantitativePolicyEnabled({ protectedResult: options.numericVerification,
    appId: options.trustedAppId, runtimeConfig: options.runtimeConfig });
}
function directory(path, install = false, create = true) {
  if(create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const s = lstatSync(path);
  if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & (install ? 0o022 : 0o077))
    || process.getuid && s.uid !== process.getuid()) throw new Error();
  return realpathSync(path);
}
function invoke(options, request, temporaryFd) {
  let fd;
  try {
    const create = request.op === 'capture';
    const base = directory(options.pluginHome, true, create);
    const cache = directory(join(base, 'active-results-v1'), false, create);
    const root = directory(join(cache, 'numeric-task-debug'), false, create);
    fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (!opened.isDirectory() || opened.mode & 0o077) return;
    const remaining = options.deadlineMs - Date.now();
    const tail = Number.isFinite(options.cleanupDeadlineMs) ? options.cleanupDeadlineMs - Date.now() - 25 : 150;
    const timeout = request.op === 'capture' ? Math.min(remaining > 10 ? remaining : tail, 150, tail) : 250;
    if (!(timeout > 10)) return;
    const raw = execFileSync(options.runtimeConfig.value('DATA_MCP_RESULT_CLI_PYTHON') || 'python3', ['-E', '-s', '-B', program], {
      input: JSON.stringify(request), encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 4096,
      stdio: ['pipe', 'pipe', 'pipe', fd, temporaryFd ?? 'ignore'],
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8' },
    });
    const id = JSON.parse(raw).id;
    return typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) ? id : undefined;
  } catch { /* Optional private diagnostics never fail delivery or echo data. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function sweepTaskDiagnostics(options, now = Date.now()) {
  invoke(options, { op: 'prune', now });
}
export function startTaskDiagnosticCleanup(options, { setTimer = setInterval, now = Date.now } = {}) {
  if (timers.has(options.pluginHome)) return;
  if (!taskDiagnosticsEnabled(options)) {
    try {
      const base = directory(options.pluginHome, true, false);
      const cache = directory(join(base, 'active-results-v1'), false, false);
      directory(join(cache, 'numeric-task-debug'), false, false);
    } catch { return; } // No off-path directory creation, only existing-store expiry.
  }
  sweepTaskDiagnostics(options, now());
  // Once retention starts, expiry must continue even after the write gate changes.
  // Pruning opens existing directories only; it never creates an off-path store.
  const timer = setTimer(() => invoke(options, { op: 'prune', now: now() }), 60_000);
  timer?.unref?.();
  timers.set(options.pluginHome, timer);
}
export function createTaskDiagnostics(options) {
  if (!taskDiagnosticsEnabled(options)) return;
  const records = [], pending = new Map();
  let bytes = 0, partial = false, done = false, draft;
  const string = value => {
    if (typeof value !== 'string') return null;
    const data = Buffer.from(value), available = Math.min(MAX_FIELD_BYTES, MAX_BYTES - bytes);
    let end = Math.min(data.length, available);
    if (end < data.length) {
      partial = true;
      while (end > 0 && (data[end] & 0xc0) === 0x80) end--;
    }
    bytes += end; return data.subarray(0, end).toString('utf8');
  };
  return {
    draft(text) {
      if (done) return;
      if (typeof text === 'string' && text.length <= 50000) draft = text;
      else partial = true;
    },
    observe(event) {
      if (done) return;
      if (event.phase === 'start') {
        if (records.length >= 2048) { partial = true; return; }
        const record = { command: string(event.command), status: 'unfinished', exitCode: null,
          stdout: null, stderr: null, combinedOutput: null };
        records.push(record); pending.set(event.id, record);
      } else {
        const record = pending.get(event.id); if (!record) return;
        pending.delete(event.id);
        Object.assign(record, { status: event.success ? 'success' : 'failed',
          exitCode: Number.isSafeInteger(event.exitCode) ? event.exitCode : event.success ? 0 : null,
          ...(event.combined ? { combinedOutput: string(event.output) } : { stdout: string(event.output), stderr: string(event.stderr), combinedOutput: string(event.diagnosticOutput) }) });
      }
    },
    finish(temporaryFd, { interrupted = false } = {}) {
      if (done) return;
      done = true;
      return invoke(options, { op: 'capture', now: Date.now(), id: randomBytes(16).toString('hex'), commands: records, draft,
        partial: interrupted || partial || pending.size > 0 }, temporaryFd);
    },
  };
}
