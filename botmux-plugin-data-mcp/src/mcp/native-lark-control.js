// Private fd3 protocol shared with the official Lark CLI Transport extension.
// The channel carries no credentials and never forwards events to the outer
// orchestrating model. Business request/ACK bodies stay inside this boundary.
import { createHash } from 'node:crypto';
import {emitToolDiagnostic,toolFailureDiagnostic,controlOperation} from './private-tool-diagnostic.js';
const MAX_FRAME = 12 * 1024 * 1024;
export function createNativeLarkControl({ nonce, scope, check, deadlineMs, diagnostic }) {
  if (!/^[a-f0-9]{64}$/.test(nonce || '')) throw new Error('protected_tool_control_configuration');
  if (scope.channelId !== createHash('sha256').update(nonce).digest('hex')) throw new Error('protected_tool_control_configuration');
  let channel, buffer = Buffer.alloc(0), closed = false, queue = Promise.resolve();
  const close = () => { closed = true; buffer.fill(0); buffer = Buffer.alloc(0); channel?.destroy(); };
  const answer = value => {
    if (!closed && channel?.writable) channel.write(JSON.stringify({ version: 1, ...value }) + '\n');
  };
  const protocolFailure=()=>{emitToolDiagnostic(diagnostic,toolFailureDiagnostic(new Error('protected_tool_control_protocol'),'control_protocol'));close();};
  const dispatch = async frame => {
    let stage='control_protocol',operation;
    try {
      if (closed || Date.now() >= deadlineMs) throw new Error('protected_tool_deadline');
      stage='authority';
      await check();
      stage='control_protocol';
      const allowed = frame?.kind === 'begin'
        ? ['version', 'nonce', 'kind', 'callId', 'command', 'method', 'url', 'body']
        : frame?.kind === 'ack' ? ['version', 'nonce', 'kind', 'callId', 'status', 'failed', 'body'] : [];
      if (!frame || frame.version !== 1 || frame.nonce !== nonce || !allowed.length
        || Object.keys(frame).some(key => !allowed.includes(key))) throw new Error('protected_tool_control_protocol');
      operation=frame.kind==='begin'?controlOperation(frame):undefined;
      stage=frame.kind==='begin'?'resource_begin':'resource_ack';
      const result = frame.kind === 'begin' ? await scope.begin(frame) : scope.acknowledge(frame);
      // Persisting an ACK is useful evidence, but cannot renew execution
      // authority after revocation or after the absolute deadline.
      stage='authority';
      await check();
      if (Date.now() >= deadlineMs) throw new Error('protected_tool_deadline');
      answer(result);
    } catch(error) { emitToolDiagnostic(diagnostic,toolFailureDiagnostic(error,stage,operation));answer({ allowed: false, capture: false }); }
  };
  return {
    attach(stream) {
      if (channel || !stream) throw new Error('protected_tool_control_channel');
      channel = stream;
      channel.on('error', close); channel.on('end', close);
      channel.on('data', chunk => {
        if (closed) return;
        if (buffer.length + chunk.length > MAX_FRAME + 16) { protocolFailure(); return; }
        const prior = buffer; buffer = Buffer.concat([buffer, chunk]); prior.fill(0);
        while (buffer.length) {
          const newline = buffer.indexOf(10);
          if (newline < 0) { if (buffer.length > 8) protocolFailure(); return; }
          const header = buffer.subarray(0, newline).toString('ascii');
          if (!/^[1-9][0-9]{0,7}$/.test(header) || Number(header) > MAX_FRAME) { protocolFailure(); return; }
          const length = newline + 1 + Number(header);
          if (buffer.length < length) return;
          let value;
          try { value = JSON.parse(buffer.subarray(newline + 1, length).toString('utf8')); }
          catch { protocolFailure(); return; }
          const remainder = Buffer.from(buffer.subarray(length)); buffer.fill(0); buffer = remainder;
          queue = queue.then(() => dispatch(value));
        }
      });
    },
    close,
    async drain() { await queue; },
    effectsPossible() { return scope.possibleEffects === true; },
  };
}
