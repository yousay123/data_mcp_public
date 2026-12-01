import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ResourceAuditBudget, RESOURCE_ACK_RESERVE_BYTES } from '../src/mcp/resource-audit-budget.js';
import { ResultStore } from '../src/mcp/result-store.js';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const home = mkdtempSync(join(tmpdir(), 'resource-budget-'));
try {
  const store = new ResultStore({ pluginHome: home, secret: 'component-key-'.repeat(4) });
  const root = join(store.root, 'resource-operations'); mkdirSync(root, { mode: 0o700 });
  const budget = new ResourceAuditBudget({ root, store, maxBytes: RESOURCE_ACK_RESERVE_BYTES * 2 + 1024 });
  const owner = { operationId: 'one', callId: 'one', channelId: 'one' };
  const first = budget.reserve(owner), second = budget.reserve({ ...owner, operationId: 'two' });
  assert.throws(() => budget.reserve({ ...owner, operationId: 'three' }), /storage_capacity/);
  assert.equal(readdirSync(root).length, 2); // refused dispatch leaves no extra reservation
  budget.release(first, { ...owner, operationId: 'foreign' });
  assert.equal(readdirSync(root).length, 2);
  budget.release(first, owner);
  const replacement = budget.reserve(owner); assert.notEqual(first, replacement);
  budget.release(first, owner); // delayed cleanup cannot remove the replacement
  assert.equal(readdirSync(root).length, 2);
  budget.release(replacement, owner);
  budget.release(second, { ...owner, operationId: 'two' });
  writeFileSync(join(root, 'committed.ack'), Buffer.alloc(2048), { mode: 0o600 });
  budget.reserve(owner);
  assert.throws(() => budget.reserve({ ...owner, operationId: 'two' }), /storage_capacity/);
  console.log('resource audit budget passed: pre-dispatch reservation, actual committed bytes, refusal cleanup, wrong owner and delayed cleanup isolation');
} finally { rmSync(home, { recursive: true, force: true }); }
