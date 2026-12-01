import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';

// Only numeric measurements cross the protected worker boundary. Never export
// commands, tool arguments, outputs, item IDs or provider response bodies.
export const NATIVE_TIMING_FIELDS = Object.freeze([
  'hostToolCallCount',
  'nativeStartupMs', 'nativeTurnMs', 'nativeSnapshotMs',
  'nativeProviderTotalMs', 'nativeProviderWallMs', 'nativeProviderMaxMs',
  'nativeProviderFirstByteTotalMs', 'nativeProviderFirstByteCount',
  'nativeProviderCompletedCount', 'nativeProviderFailedCount', 'nativeProviderIncompleteCount',
  'nativeProviderCancelledCount', 'nativeProviderInterruptedCount', 'nativeProviderTerminalIncompleteCount',
  'nativeProviderFirstContentTotalMs', 'nativeProviderFirstContentCount', 'nativeStreamUnobservedCount',
  'nativeProviderSignatureCount', 'nativeProviderRepeatCount',
  'nativeImageToolRequestedCount', 'nativeImageViewEventCount',
  'nativeProviderImageRequestCount', 'nativeProviderImagePartCount', 'nativeProviderImageDispatchedCount',
  'nativeProviderImageCompletedCount', 'nativeProviderImageFailedCount',
  'nativeProviderImageUnconfirmedCount', 'nativeProviderImageInFlightCount',
  'nativeToolCount', 'nativeToolFailedCount', 'nativeToolIncompleteCount',
  'nativeToolTotalMs', 'nativeToolWallMs', 'nativeCommandCount',
  'nativeCommandExecutionMs', 'nativeFileChangeCount',
  'nativeCommandSignatureCount', 'nativeCommandRepeatCount',
  'tokenBudgetCacheHits', 'tokenBudgetCacheMisses', 'tokenBudgetCacheEvictions',
]);

export function safeNativeTiming(value) {
  return Object.fromEntries(NATIVE_TIMING_FIELDS.flatMap(key =>
    Number.isSafeInteger(value?.[key]) && value[key] >= 0 ? [[key, value[key]]] : []));
}

export function nativeTimingAudit(value) {
  return Object.fromEntries(Object.entries(safeNativeTiming(value))
    .map(([key, count]) => [key.replace(/[A-Z]/g, char => `_${char.toLowerCase()}`), count]));
}

// Context-overflow recovery may run the native executor twice, separated by
// chunk analysis. Preserve both native measurements without treating the map
// stage as native execution or adding maxima together.
export function combineNativeTiming(previous, next) {
  const a = safeNativeTiming(previous), b = safeNativeTiming(next);
  return Object.fromEntries(NATIVE_TIMING_FIELDS.flatMap(key => {
    if (a[key] === undefined && b[key] === undefined) return [];
    const count = key === 'nativeProviderMaxMs'
      ? Math.max(a[key] || 0, b[key] || 0) : (a[key] || 0) + (b[key] || 0);
    return Number.isSafeInteger(count) ? [[key, count]] : [];
  }));
}

const TOOL_TYPES = new Set(['commandExecution', 'fileChange', 'mcpToolCall',
  'dynamicToolCall', 'webSearch', 'imageView', 'imageGeneration', 'toolSearch']);
const ms = value => Math.max(0, Math.round(value));

// Inspect only Responses content slots, never JSON-looking text, arguments or
// arbitrary nested data. Codex returns view_image content in function outputs.
function inputImageCount(payload) {
  if (!Array.isArray(payload?.input)) return 0;
  let count = 0;
  for (const item of payload.input) {
    const parts = item?.type === 'function_call_output' ? item.output
      : (item?.type === 'message' || item?.type === undefined && typeof item?.role === 'string') ? item.content : undefined;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (part?.type === 'input_image' && (typeof part.image_url === 'string' && part.image_url.length
        || typeof part.file_id === 'string' && part.file_id.length)) count++;
    }
  }
  return count;
}

// A sweep of start/end events avoids double counting parallel calls. Tool IDs
// are retained only in this task to ignore duplicate protocol notifications.
function wallClock(now) {
  let active = 0, began = 0, elapsed = 0;
  return {
    start() { if (active++ === 0) began = now(); },
    end() { if (active > 0 && --active === 0) elapsed += now() - began; },
    read() { return ms(elapsed + (active ? now() - began : 0)); },
  };
}

export function createNativeTiming(now = () => performance.now()) {
  const began = now(), tools = new Map(), completed = new Set();
  const providerSignatures = new Set(), commandSignatures = new Set(), imageCalls = new Set();
  const signature = value => createHash('sha256').update(value).digest('hex');
  const providerWall = wallClock(now), toolWall = wallClock(now);
  const values = Object.fromEntries(NATIVE_TIMING_FIELDS.map(key => [key, 0]));
  let turnStart, turnEnd, openProviders = 0, openImageProviders = 0;
  return {
    startTurn() { if (turnStart === undefined) { turnStart = now(); values.nativeStartupMs = ms(turnStart - began); } },
    endTurn() { if (turnStart !== undefined && turnEnd === undefined) turnEnd = now(); },
    // A requested tool, a local imageView event, and a completed provider request
    // are separate observations. None proves visual accuracy or the final file.
    imageToolRequested(id) {
      if (typeof id !== 'string' || !id.length || id.length > 1024 || imageCalls.has(id)) return;
      imageCalls.add(id); values.nativeImageToolRequestedCount++;
    },
    provider(body, payload) {
      if (Buffer.isBuffer(body)) {
        const key=signature(body); values.nativeProviderSignatureCount++;
        if (providerSignatures.has(key)) values.nativeProviderRepeatCount++;
        providerSignatures.add(key);
      }
      const images = inputImageCount(payload);
      if (images) {
        values.nativeProviderImageRequestCount++; values.nativeProviderImagePartCount += images;
        openImageProviders++;
      }
      const started = now(); providerWall.start(); openProviders++; let first = false, generated = false, ended = false, dispatched = false;
      return {
        dispatched() {
          if (dispatched || ended) return;
          dispatched = true;
          if (images) values.nativeProviderImageDispatchedCount++;
        },
        firstByte() {
          // Called when response headers arrive; this is not token TTFT.
          if (first || ended) return;
          first = true; values.nativeProviderFirstByteCount++;
          values.nativeProviderFirstByteTotalMs += ms(now() - started);
        },
        firstContent() {
          if (generated || ended) return;
          generated=true; values.nativeProviderFirstContentCount++;
          values.nativeProviderFirstContentTotalMs+=ms(now()-started);
        },
        unobserved() { values.nativeStreamUnobservedCount++; },
        end(outcome) {
          if (ended) return; ended = true; openProviders--;
          const elapsed = ms(now() - started); providerWall.end();
          values.nativeProviderTotalMs += elapsed;
          values.nativeProviderMaxMs = Math.max(values.nativeProviderMaxMs, elapsed);
          const field = outcome === true || outcome === 'completed' ? 'nativeProviderCompletedCount'
            : outcome === false || outcome === 'failed' ? 'nativeProviderFailedCount'
            : outcome === 'cancelled' ? 'nativeProviderCancelledCount'
            : outcome === 'incomplete' ? 'nativeProviderTerminalIncompleteCount' : 'nativeProviderInterruptedCount';
          values[field]++;
          if (images) {
            openImageProviders--;
            const imageField = outcome === true || outcome === 'completed' ? 'nativeProviderImageCompletedCount'
              : outcome === false || outcome === 'failed' ? 'nativeProviderImageFailedCount'
                : 'nativeProviderImageUnconfirmedCount';
            values[imageField]++;
          }
        },
      };
    },
    item(method, item) {
      if (!TOOL_TYPES.has(item?.type) || typeof item.id !== 'string') return;
      if (method === 'item/started') {
        if (!tools.has(item.id) && !completed.has(item.id)) {
          tools.set(item.id, now()); toolWall.start();
        }
      } else if (method === 'item/completed' && !completed.has(item.id)) {
        completed.add(item.id); values.nativeToolCount++;
        if (tools.has(item.id)) {
          values.nativeToolTotalMs += ms(now() - tools.get(item.id));
          tools.delete(item.id); toolWall.end();
        }
        if (item.status === 'failed' || item.status === 'declined'
          || Number.isInteger(item.exitCode) && item.exitCode !== 0) values.nativeToolFailedCount++;
        if (item.type === 'fileChange') values.nativeFileChangeCount++;
        if (item.type === 'imageView') values.nativeImageViewEventCount++;
        if (item.type === 'commandExecution') {
          values.nativeCommandCount++;
          if (typeof item.command==='string' && typeof item.cwd==='string') {
            const key=signature(JSON.stringify([item.command,item.cwd,item.source??null]));
            values.nativeCommandSignatureCount++;
            if(commandSignatures.has(key))values.nativeCommandRepeatCount++;
            commandSignatures.add(key);
          }
          if (Number.isSafeInteger(item.durationMs) && item.durationMs >= 0) values.nativeCommandExecutionMs += item.durationMs;
        }
      }
    },
    snapshot() {
      const started = now(); let ended = false;
      return () => { if (!ended) { ended = true; values.nativeSnapshotMs += ms(now() - started); } };
    },
    read() {
      return safeNativeTiming({ ...values,
        nativeStartupMs: turnStart === undefined ? ms(now() - began) : values.nativeStartupMs,
        nativeTurnMs: turnStart === undefined ? 0 : ms((turnEnd ?? now()) - turnStart),
        nativeProviderWallMs: providerWall.read(), nativeToolWallMs: toolWall.read(),
        nativeProviderIncompleteCount: openProviders,
        nativeProviderImageInFlightCount: openImageProviders,
        nativeToolIncompleteCount: tools.size,
      });
    },
  };
}
