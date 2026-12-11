import { StringDecoder } from 'node:string_decoder';

const MAX_EVENT_BYTES = 64 * 1024;
const CONTENT_EVENTS = new Set(['response.output_text.delta', 'response.function_call_arguments.delta',
  'response.reasoning_text.delta', 'response.reasoning_summary_text.delta']);
const TERMINALS = new Map([['response.completed','completed'], ['response.failed','failed'],
  ['response.incomplete','incomplete'], ['error','failed']]);

// Observe a bounded SSE frame inside the protected worker. Never export event
// bodies or alter the bytes forwarded to the CLI. Oversized/unparseable events
// are counted as unobserved, never turned into successful model completions.
export function createNativeStreamMetrics({ onContent, onTerminal, onUnobserved, onImageToolRequested, onModel }) {
  const decoder = new StringDecoder('utf8');
  let line = '', lineBytes = 0, lineHasContent = false, data = [], event = '', bytes = 0, skipped = false, finished = false, content = false;
  function dispatch() {
    if (skipped) onUnobserved();
    else if (data.length) {
      try {
        const item = JSON.parse(data.join('\n'));
        if (!item || typeof item!=='object' || Array.isArray(item)) throw new Error('invalid_event');
        const type = typeof item?.type === 'string' ? item.type : event;
        onModel?.(item.response?.model);
        if (!content && CONTENT_EVENTS.has(type) && typeof item.delta === 'string' && item.delta.length) {
          content = true; onContent();
        }
        const terminal = TERMINALS.get(type); if (terminal) onTerminal(terminal);
        if (type === 'response.output_item.done' && item.item?.type === 'function_call'
          && ['view_image', 'functions.view_image'].includes(item.item.name)) {
          onImageToolRequested?.(item.item.call_id);
        }
      } catch { onUnobserved(); }
    }
    data=[]; event=''; bytes=0; skipped=false;
  }
  function accept(value) {
    if (value.endsWith('\r')) value=value.slice(0,-1);
    if (!value) { dispatch(); return; }
    bytes += Buffer.byteLength(value);
    if (bytes > MAX_EVENT_BYTES) { skipped=true; data=[]; return; }
    if (skipped) return;
    if (value.startsWith('event:')) event=value.slice(6).trim();
    else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /u,''));
  }
  function consume(text) {
    let offset=0;
    for (;;) {
      const next=text.indexOf('\n',offset);
      const part=next<0?text.slice(offset):text.slice(offset,next);
      if (/[^\r]/u.test(part)) lineHasContent=true;
      lineBytes+=Buffer.byteLength(part);
      if (lineBytes > MAX_EVENT_BYTES) { skipped=true; line=''; data=[]; }
      else if (!skipped) line+=part;
      if (next<0) break;
      // An empty delimiter must still reset an oversized/discarded frame.
      if (skipped) { if (!lineHasContent) dispatch(); }
      else accept(line);
      line=''; lineBytes=0; lineHasContent=false; offset=next+1;
      if (offset===text.length) break;
    }
  }
  return {
    push(bytes) { if (!finished) consume(decoder.write(bytes)); },
    finish() {
      if (finished) return; finished=true;
      consume(decoder.end());
      // EOF/error is not an SSE event delimiter. A truncated terminal must
      // never turn an interrupted transfer into a successful response.
      if (line || data.length || event || bytes || skipped) onUnobserved();
      line=''; data=[]; event=''; bytes=0; skipped=false;
    },
  };
}
