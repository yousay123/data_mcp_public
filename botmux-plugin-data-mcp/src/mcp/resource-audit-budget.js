import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readPrivateFile } from './private-paths.js';

// One maximum 8 MiB provider body, its base64 proof envelope and at most 1 MiB
// of journal growth. This reserves physical audit capacity before dispatch;
// it is not a row/metric/analysis limit. Unknown writes retain their reserve.
export const RESOURCE_ACK_RESERVE_BYTES = 13 * 1024 * 1024;
const fail = code => { throw new Error(`protected_tool_${code}`); };
export class ResourceAuditBudget {
  constructor({ root, store, maxBytes }) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) fail('operation_storage_capacity');
    this.root = root; this.store = store; this.maxBytes = maxBytes;
  }
  syncDirectory() { if (process.platform !== 'win32') { const fd = openSync(this.root, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } } }
  snapshot() {
    // Proofs and records are immutable temp+rename writes. A stable directory
    // generation prevents undercounting a reserve->proof transition across
    // concurrent parent processes, without an orphanable global lock.
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = lstatSync(this.root, { bigint: true });
      const names = readdirSync(this.root); let used = 0, reserved = 0;
      for (const name of names) {
        let stat;
        try { stat = lstatSync(join(this.root, name)); } catch (error) { if (error.code === 'ENOENT') { stat = undefined; } else throw error; }
        if (!stat) continue;
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.mode & 0o077
          || process.getuid && stat.uid !== process.getuid()) fail('operation_storage_invalid');
        if (/^reserve-[a-f0-9-]{36}\.json$/.test(name)) { if (stat.size > 4096) fail('operation_storage_invalid'); reserved++; }
        else if (!name.endsWith('.lock')) used += stat.size;
      }
      const after = lstatSync(this.root, { bigint: true });
      if (before.ino === after.ino && before.dev === after.dev && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs) {
        return { used, reserved, names: new Set(names) };
      }
    }
    fail('operation_storage_busy');
  }
  reserve(owner) {
    // Never reuse a reservation filename: a delayed release from another
    // process cannot unlink a newly reused slot between read and unlink.
    const name = `reserve-${randomUUID()}.json`;
    const fd = openSync(join(this.root, name), 'wx', 0o600);
    try {
      const value = { schemaVersion: 1, operationId: owner.operationId, callId: owner.callId, channelId: owner.channelId };
      if (owner.namespace !== undefined) {
        if (!/^[a-f0-9]{64}$/.test(owner.namespace)) fail('operation_storage_invalid');
        value.namespace = owner.namespace;
      }
      writeFileSync(fd, JSON.stringify({ ...value, mac: this.store.digest('resource-audit-reserve-v1', [JSON.stringify(value)]) }));
      fsyncSync(fd); this.syncDirectory();
      const current = this.snapshot();
      if (value.namespace) for (const other of current.names) {
        if (other === name || !/^reserve-[a-f0-9-]{36}\.json$/.test(other)) continue;
        let prior;
        try { prior = JSON.parse(readPrivateFile(this.root, other, 4096)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        const {mac, ...core} = prior;
        if (mac !== this.store.digest('resource-audit-reserve-v1', [JSON.stringify(core)])) fail('operation_storage_invalid');
        if (core.namespace === value.namespace) fail('outcome_unknown');
      }
      if (current.used + current.reserved * RESOURCE_ACK_RESERVE_BYTES > this.maxBytes) fail('operation_storage_capacity');
      return name;
    } catch (error) { try { unlinkSync(join(this.root, name)); this.syncDirectory(); } catch {} throw error; }
    finally { closeSync(fd); }
  }
  release(name, owner) {
    if (!/^reserve-[a-f0-9-]{36}\.json$/.test(name || '')) fail('operation_storage_invalid');
    let value;
    try { value = JSON.parse(readPrivateFile(this.root, name, 4096).toString('utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const { mac, ...core } = value;
    if (mac !== this.store.digest('resource-audit-reserve-v1', [JSON.stringify(core)])) fail('operation_storage_invalid');
    // An ACK cleanup retry never owns another operation's reservation.
    if (core.operationId !== owner.operationId || core.callId !== owner.callId || core.channelId !== owner.channelId) return;
    try { unlinkSync(join(this.root, name)); this.syncDirectory(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
