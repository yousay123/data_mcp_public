import assert from 'node:assert/strict';
import { createNativeHostTools } from '../src/result-agent/native-host-tools.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};
const params = (callId = 'one', args = ['base', '+base-create', '--name', 'protocol-fixture']) => ({
  tool: 'lark_cli', threadId: 'thread-fixture', turnId: 'turn-fixture', callId, arguments: { args },
});
const acknowledged = { exitCode: 0, stdout: '{}', stderr: '', effectsPossible: true };
const binding = () => ({ threadId: 'thread-fixture', turnId: 'turn-fixture' });
const tools = execute => createNativeHostTools({ execute, binding, check: () => {}, deadlineMs: Date.now() + 10_000 });

{
  let calls = 0;
  const task = tools(async () => { calls++; return acknowledged; });
  const [first, replay] = await Promise.all([task.handle(params()), task.handle(params())]);
  assert.equal(first.success, true);
  assert.deepEqual(first, replay);
  assert.equal(calls, 1);
  const conflict = await task.handle(params('one', ['base', '--help']));
  assert.equal(conflict.success, false);
  for (const changed of [{ threadId: 'foreign' }, { turnId: 'foreign' }]) {
    assert.equal((await task.handle({ ...params('foreign'), ...changed })).success, false);
  }
  assert.equal(calls, 1);
  await task.finish();
}
{
  let calls = 0;
  const task = tools(async () => { calls++; throw new Error('ack_lost'); });
  assert.equal((await task.handle(params())).success, false);
  assert.equal((await task.handle(params('two'))).success, false);
  assert.equal(calls, 1);
  await assert.rejects(task.finish(), /external_tool_outcome_unknown/);
}
{
  let calls = 0;
  const task = tools(async () => ++calls === 1
    ? { exitCode: 77, stdout: '', stderr: 'protected_tool_user_authorization_required', effectsPossible: false }
    : acknowledged);
  assert.equal((await task.handle(params())).success, false);
  assert.equal(task.audit().hostToolEffectsPossible, false);
  assert.equal((await task.handle(params('two'))).success, true);
  await task.finish();
  assert.equal(calls, 2);
}
{
  const wait = deferred();
  const task = tools(async () => { await wait.promise; return acknowledged; });
  const first = task.handle(params());
  await Promise.resolve();
  assert.equal(task.audit().hostToolEffectsPossible, true);
  let finished = false;
  const finish = task.finish().then(() => { finished = true; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(finished, false);
  wait.resolve(); await first; await finish;
  assert.equal(finished, true);
  assert.equal(task.audit().hostToolCallCount, 1);
}
{
  const wait = deferred();
  const task = tools(async () => { await wait.promise; return { ...acknowledged, effectsPossible: false }; });
  const first = task.handle(params());
  await Promise.resolve();
  const finish = assert.rejects(task.finish(), /external_tool_outcome_unknown/);
  task.cancel();
  await finish;
  wait.resolve(); await first;
  assert.equal(task.audit().hostToolEffectsPossible, true);
  assert.equal((await task.handle(params('after-cancel'))).success, false);
}
{
  const wait = deferred();
  const deadlineMs = Date.now() + 25;
  const task = createNativeHostTools({ binding, check: () => {}, deadlineMs,
    execute: async () => { await wait.promise; return acknowledged; } });
  const first = task.handle(params()); await Promise.resolve();
  try { await assert.rejects(task.finish(), /external_tool_outcome_unknown/); }
  finally { wait.resolve(); await first; }
  assert.equal(task.audit().hostToolEffectsPossible, true);
}
{
  const wait = deferred(); let current = true;
  const task = createNativeHostTools({ binding, deadlineMs: Date.now() + 10_000,
    check: () => { if (!current) throw new Error('revoked'); },
    execute: async () => { await wait.promise; return acknowledged; } });
  const first = task.handle(params()); await Promise.resolve(); current = false;
  wait.resolve(); assert.equal((await first).success, false);
  await assert.rejects(task.finish(), /external_tool_outcome_unknown/);
}
{
  const wait = deferred(), now = Date.now;
  const task = tools(async () => { await wait.promise; return acknowledged; });
  const first = task.handle(params()); await Promise.resolve(); Date.now = () => now() + 20_000;
  try {
    wait.resolve(); assert.equal((await first).success, false);
    await assert.rejects(task.finish(), /external_tool_outcome_unknown/);
  } finally { Date.now = now; }
}
// File objects preserve ordinary argv semantics; preparation is local work,
// and a preparation failure must not invent an external write.
{
  let prepared = 0, executed = 0;
  const file = { file: 'tmp/request.json', prefix: '@' };
  const task = createNativeHostTools({ binding, check: () => {}, deadlineMs: Date.now() + 10_000,
    prepare: async args => {
      prepared++;
      assert.deepEqual(args[3], file);
      return { args: [...args.slice(0, 3), '__botmux_file_3__'], files: [{ index: 3, name: 'request.json', prefix: '@', data: 'e30=' }] };
    }, execute: async request => {
      executed++;
      assert.equal(request.args[3], '__botmux_file_3__');
      assert.deepEqual(request.files, [{ index: 3, name: 'request.json', prefix: '@', data: 'e30=' }]);
      return acknowledged;
    } });
  const call = params('file', ['base', '+record-batch-create', '--json', file]);
  const [first, replay] = await Promise.all([task.handle(call), task.handle(call)]);
  assert.equal(first.success, true); assert.deepEqual(first, replay);
  assert.equal(prepared, 1); assert.equal(executed, 1);
  assert.equal((await task.handle(params('file', ['base', '+record-batch-create', '--json', { file: 'tmp/different.json' }]))).success, false);
  assert.equal(executed, 1); await task.finish();
}
{
  let prepared = 0, executed = 0;
  const task = createNativeHostTools({ binding, check: () => {}, deadlineMs: Date.now() + 10_000,
    prepare: async args => { if (++prepared === 1) throw new Error('local_snapshot_failed'); return { args }; },
    execute: async () => { executed++; return acknowledged; } });
  assert.equal((await task.handle(params('prepare-failed', ['base', '--json', { file: 'tmp/missing.json' }]))).success, false);
  assert.equal(task.audit().hostToolEffectsPossible, false); assert.equal(task.audit().hostToolCallCount, 0);
  assert.equal((await task.handle(params('prepare-recovered'))).success, true);
  assert.equal(executed, 1); await task.finish();
}
{
  const wait = deferred(); let current = true, executed = 0;
  const task = createNativeHostTools({ binding, deadlineMs: Date.now() + 10_000,
    check: () => { if (!current) throw new Error('revoked'); },
    prepare: async args => { await wait.promise; return { args }; },
    execute: async () => { executed++; return acknowledged; } });
  const call = task.handle(params('cancel-prepare', ['base', '--json', { file: 'tmp/request.json' }]));
  await Promise.resolve(); current = false; task.cancel(); wait.resolve();
  assert.equal((await call).success, false); assert.equal(executed, 0);
  assert.equal(task.audit().hostToolEffectsPossible, false);
}
{
  const wait = deferred(), now = Date.now; let executed = 0;
  const deadlineMs = now() + 10_000;
  const task = createNativeHostTools({ binding, deadlineMs,
    check: () => { if (Date.now() >= deadlineMs) throw new Error('deadline'); },
    prepare: async args => { await wait.promise; return { args }; },
    execute: async () => { executed++; return acknowledged; } });
  const call = task.handle(params('deadline-prepare', ['base', '--json', { file: 'tmp/request.json' }]));
  await Promise.resolve(); Date.now = () => now() + 20_000;
  try { wait.resolve(); assert.equal((await call).success, false); assert.equal(executed, 0); assert.equal(task.audit().hostToolEffectsPossible, false); }
  finally { Date.now = now; }
}
console.log('protected host-tool components passed: binding, replay/conflict, unknown fence, known pre-execution failure, in-flight/cancel/deadline');
{
  let signaled = 0;
  const task = createNativeHostTools({ execute: async () => ({ exitCode: 1, stdout: '', stderr: '', effectsPossible: true }),
    binding, check: () => {}, deadlineMs: Date.now() + 10_000, onUncertain: () => { signaled++; } });
  assert.equal((await task.handle(params('immediate'))).success, false);
  assert.equal(signaled, 1); // Signals failure before waiting for model completion.
  await task.handle(params('after-unknown')); assert.equal(signaled, 1);
  await assert.rejects(task.finish(), /external_tool_outcome_unknown/);
}
