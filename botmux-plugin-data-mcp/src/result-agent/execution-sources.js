// Task-private evidence from trusted CLI events, never assistant text/arguments.
// Evidence is not persisted here or returned to the outer model. The optional
// command observer feeds the separate app-gated private diagnostic collector.
export function createExecutionSources({ snapshot = () => ({ hashes: {}, outputs: [] }), maxBytes = 32 * 1024 * 1024, onCommand } = {}) {
  const pending = new Set(), writes = new Set(), finished = new Set(), writtenPaths = new Set(), outputs = [], fileSkipReasons = new Set();
  let bytes = 0, incomplete = false, commands = 0, localCommands = 0, files = 0, failed = false, unknownWrites = false, finalized = false, baseline;
  try { baseline = snapshot(); incomplete ||= baseline.incomplete === true; if (baseline.incomplete) fileSkipReasons.add('snapshot_incomplete'); } catch { incomplete = true; fileSkipReasons.add('snapshot_unavailable'); }
  const collect = text => {
    if (typeof text !== 'string') return false;
    const size = Buffer.byteLength(text);
    if (bytes + size > maxBytes) { incomplete = true; return false; }
    bytes += size; outputs.push(text); return true;
  };
  const observe = event => { try { onCommand?.(event); } catch {} };
  return {
    start(id, command) {
      if (finalized || typeof id !== 'string' || !id || pending.has(id) || finished.has(id)) return;
      pending.add(id);
      observe({ phase: 'start', id, command });
    },
    complete(id, { success, output, outputComplete = true, exitCode, stderr, combined = false, diagnosticOutput } = {}) {
      if (finalized || !pending.delete(id) || finished.has(id)) return;
      finished.add(id);
      observe({ phase: 'complete', id, success, output, exitCode, stderr, combined, diagnosticOutput });
      localCommands++;
      if (!success) { failed = true; return; }
      commands++; incomplete ||= !outputComplete; collect(output);
    },
    fileChange(id, phase, paths) {
      if (finalized || typeof id !== 'string' || !id) return;
      if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string' || !path || path.length > 4096)) unknownWrites = true;
      else for (const path of paths) writtenPaths.add(path);
      if (phase === 'start') writes.add(id);
      else if (phase === 'complete') writes.delete(id);
    },
    observeOutput(text) { if (!finalized) { commands++; collect(text); } },
    finish() {
      if (finalized) return;
      finalized = true;
      // Event delivery may lag filesystem writes. Attribute no per-command
      // directory snapshot; wait for process termination and the full event log.
      if (!baseline) fileSkipReasons.add('snapshot_unavailable');
      if (failed) fileSkipReasons.add('failed_command');
      if (pending.size) fileSkipReasons.add('unfinished_command');
      if (writes.size) fileSkipReasons.add('unfinished_edit');
      if (unknownWrites) fileSkipReasons.add('unknown_edit_target');
      if (!baseline || pending.size || writes.size || unknownWrites) { incomplete = true; return; }
      // The CLI log cannot reliably attribute writes to individual commands.
      // Use changed tmp text files after shutdown, including failed-command
      // files; direct edit inodes and deliverables remain excluded by snapshot.
      if (!localCommands) return;
      try {
        const after = snapshot(baseline.hashes, [...writtenPaths]);
        incomplete ||= after.incomplete === true;
        if (after.incomplete) fileSkipReasons.add('snapshot_incomplete');
        for (const text of after.outputs || []) { if (collect(text)) files++; else fileSkipReasons.add('evidence_capacity'); }
      } catch { incomplete = true; fileSkipReasons.add('snapshot_unavailable'); }
    },
    read() { return { outputs: [...outputs], incomplete: incomplete || pending.size > 0 || writes.size > 0, commandCount: commands, fileCount: files, fileSkipReasons: [...fileSkipReasons].sort() }; },
  };
}
