import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { prepareQueryExcelExport } from '../src/mcp/query-excel-export.js';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const script = fileURLToPath(import.meta.url);
const hash = value => createHash('sha256').update(value).digest('hex');
const decode = result => JSON.parse(result.content[0].text);

if (process.argv[2] === '--restart') {
  const input = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const result = await prepareQueryExcelExport({ ...input, execute: async () => {
    throw new Error('restart_must_not_execute');
  } });
  assert.equal(decode(result).error_code, 'export_delivery_state_unconfirmed');
  console.log('restart_reserved_no_execute');
} else {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'single-export-adversarial-')));
  const caller = { source: 'gateway_meta', senderType: 'user', requestUserUnionId: 'on_adversarial',
    requestUserOpenId: 'ou_adversarial', requestLarkAppId: 'cli_adversarial', turnId: 'om_adversarial' };
  const args = { sql: 'SELECT synthetic_private_value', query_plan_id: 'plan_adversarial' };
  const canary = 'ADVERSARIAL_PRIVATE_ROWS_NEVER_METADATA';
  const bytes = Buffer.from(`PK\u0003\u0004${canary}`);
  const failures = [];
  let cases = 0;
  let sequence = 0;

  function setup(changes = {}) {
    const home = join(root, `case-${++sequence}`);
    fs.mkdirSync(home, { mode: 0o700 });
    const pluginHome = join(home, 'plugin');
    const exportRoot = join(home, 'service');
    const agentAttachmentsRoot = join(home, 'attachments');
    for (const directory of [pluginHome, exportRoot, agentAttachmentsRoot]) fs.mkdirSync(directory, { mode: 0o700 });
    const boundCaller = { ...caller, ...changes };
    const exportId = `export-${randomUUID().replaceAll('-', '')}`;
    const directory = join(exportRoot, exportId);
    fs.mkdirSync(directory, { mode: 0o700 });
    const path = join(directory, 'synthetic.xlsx');
    fs.writeFileSync(path, bytes, { mode: 0o600 });
    const expires = new Date(Date.now() + 60000).toISOString();
    const receiptPath = join(directory, 'receipt.json');
    const receipt = { schema_version: 1, status: 'complete', export_id: exportId, filename: 'synthetic.xlsx',
      file_bytes: bytes.length, file_sha256: hash(bytes), row_count: 2, union_id: boundCaller.requestUserUnionId,
      lark_app_id: boundCaller.requestLarkAppId, session_id: 'session_adversarial', turn_id: boundCaller.turnId,
      sender_type: boundCaller.senderType, requested_sql_sha256: hash(args.sql), truncated: false,
      file_expires_at: expires, ...(boundCaller.taskId ? { task_id: boundCaller.taskId } : {}),
      ...(boundCaller.callerSource ? { caller_source: boundCaller.callerSource } : {}) };
    const persist = () => fs.writeFileSync(receiptPath, JSON.stringify(receipt), { mode: 0o600 });
    persist();
    const body = { status: 'success', rows: [{ private: canary }], sample_rows: [canary],
      file: { path, export_id: exportId, filename: 'synthetic.xlsx', bytes: bytes.length,
        sha256: hash(bytes), row_count: 2, expires_at: expires }, receipt: { path: receiptPath } };
    let calls = 0;
    const input = { caller: boundCaller, args: { ...args }, sessionId: 'session_adversarial', pluginHome,
      exportRoot, agentAttachmentsRoot, protectedDelivery: false, handoff: 'agent',
      execute: async () => { calls++; return body; } };
    const outbound = join(agentAttachmentsRoot, boundCaller.requestLarkAppId, 'u', boundCaller.requestUserOpenId || 'ou_missing',
      'data-mcp-exports', hash(input.sessionId));
    return { home, input, body, receipt, persist, outbound, calls: () => calls };
  }

  function failed(result) {
    assert.equal(decode(result).status, 'failed', JSON.stringify(result));
    assert.equal(result._meta, undefined);
    const text = JSON.stringify(result);
    for (const forbidden of [canary, 'botmuxHostDelivery', 'file://', root, '"path":', '"files":']) {
      assert(!text.includes(forbidden), `failure leaked ${forbidden}`);
    }
  }

  function noStaged(test) {
    if (fs.existsSync(test.outbound)) assert.deepEqual(fs.readdirSync(test.outbound), []);
  }

  async function check(name, work) {
    cases++;
    try { await work(); console.log(`PASS ${name}`); }
    catch (error) { failures.push(name); console.error(`FAIL ${name}: ${error.stack}`); }
  }

  async function restart(test) {
    const fixture = join(test.home, 'restart.json');
    fs.writeFileSync(fixture, JSON.stringify(test.input), { mode: 0o600 });
    const child = spawnSync(process.execPath, [script, '--restart', fixture], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    assert(child.stdout.includes('restart_reserved_no_execute'));
  }

  async function withFsFault(replacements, work) {
    const originals = Object.fromEntries(Object.keys(replacements).map(key => [key, fs[key]]));
    try {
      for (const [key, value] of Object.entries(replacements)) fs[key] = value(originals[key]);
      syncBuiltinESMExports();
      return await work();
    } finally {
      Object.assign(fs, originals);
      syncBuiltinESMExports();
    }
  }

  try {
    await check('agent success exposes metadata only and leaves host outbound unused', async () => {
      const test = setup();
      const result = await prepareQueryExcelExport(test.input);
      const value = decode(result);
      assert.deepEqual(Object.keys(value).sort(), ['bytes', 'filename', 'path', 'row_count', 'status']);
      assert.equal(value.status, 'ready');
      assert.equal(dirname(value.path), test.outbound);
      assert.equal(value.row_count, 2);
      assert.equal(value.bytes, bytes.length);
      assert.deepEqual(fs.readFileSync(value.path), bytes);
      assert.equal(fs.statSync(value.path).mode & 0o777, 0o600);
      assert.equal(result._meta, undefined);
      assert(!JSON.stringify(result).includes(canary));
      assert(!fs.existsSync(join(test.input.pluginHome, 'outbound')));
    });

    await check('host delivery remains host-owned and does not need an agent directory', async () => {
      const test = setup();
      const result = await prepareQueryExcelExport({ ...test.input, handoff: 'host', agentAttachmentsRoot: undefined,
        caller: { ...test.input.caller, hostCapabilities: ['result_delivery_v1'] } });
      assert.equal(decode(result).status, 'submitted');
      assert.equal(result._meta.botmuxHostDelivery.files.length, 1);
      assert(!JSON.stringify(result.content).includes(canary));
    });

    await check('protected output cannot hand an agent a readable file', async () => {
      const test = setup();
      const result = await prepareQueryExcelExport({ ...test.input, protectedDelivery: true,
        caller: { ...test.input.caller, hostCapabilities: ['result_delivery_v1', 'result_delivery_receipt_only_v1'] } });
      failed(result);
      assert.equal(decode(result).error_code, 'export_host_identity_required');
      assert.equal(test.calls(), 0);
      noStaged(test);
    });

    const schedule = { callerSource: 'schedule_creator', taskId: 'task_adversarial',
      turnId: 'schedule:task_adversarial:turn_1', senderType: 'bot' };
    await check('trusted schedule creator receipt binds exact task/source/turn', async () => {
      const test = setup(schedule);
      const result = decode(await prepareQueryExcelExport(test.input));
      assert.equal(result.status, 'ready');
      assert.equal(dirname(result.path), test.outbound);
      assert(result.path.includes(`/u/${caller.requestUserOpenId}/`));
      assert.equal(test.calls(), 1);
    });

    for (const [name, changes] of [
      ['bot human impostor', { senderType: 'bot' }],
      ['app human impostor', { senderType: 'app' }],
      ['model caller source', { source: 'model' }],
      ['forged schedule prefix', { turnId: 'schedule:task_adversarial:turn_1' }],
      ['schedule missing task', { ...schedule, taskId: undefined }],
      ['schedule mismatched task', { ...schedule, taskId: 'task_other' }],
      ['schedule wrong source', { ...schedule, callerSource: 'model' }],
      ['schedule empty turn suffix', { ...schedule, turnId: 'schedule:task_adversarial:' }],
      ['schedule invalid task', { ...schedule, taskId: '../escape' }],
      ['schedule app sender', { ...schedule, senderType: 'app' }],
      ['schedule missing sender', { ...schedule, senderType: undefined }],
      ['missing open id', { requestUserOpenId: undefined }],
      ['open id path traversal', { requestUserOpenId: 'ou_good/../../escape' }],
    ]) await check(`${name} denied before execute`, async () => {
      const test = setup(changes);
      failed(await prepareQueryExcelExport(test.input));
      assert.equal(test.calls(), 0);
    });

    for (const [name, receiptChanges] of [
      ['schedule task', { task_id: 'task_foreign' }], ['schedule source', { caller_source: 'model' }],
      ['schedule turn', { turn_id: 'schedule:task_adversarial:turn_foreign' }],
      ['schedule union', { union_id: 'on_foreign' }], ['schedule sender', { sender_type: 'user' }],
      ['schedule app', { lark_app_id: 'cli_foreign' }], ['schedule session', { session_id: 'session_foreign' }],
      ['schedule sql', { requested_sql_sha256: hash('SELECT foreign') }],
    ]) await check(`receipt ${name} mismatch leaves no staged file`, async () => {
      const test = setup(schedule);
      Object.assign(test.receipt, receiptChanges); test.persist();
      failed(await prepareQueryExcelExport(test.input)); noStaged(test);
      await restart(test);
    });

    await check('human cannot accept a schedule receipt', async () => {
      const test = setup();
      Object.assign(test.receipt, { task_id: 'task_other', caller_source: 'schedule_creator' }); test.persist();
      failed(await prepareQueryExcelExport(test.input)); noStaged(test);
    });

    for (const kind of ['missing', 'relative', 'symlink', 'weak-root', 'symlink-app', 'weak-app',
      'symlink-export-root', 'weak-export-root']) {
      await check(`${kind} attachments directory denied before execute`, async () => {
        const test = setup();
        if (kind === 'missing') test.input.agentAttachmentsRoot = undefined;
        if (kind === 'relative') test.input.agentAttachmentsRoot = 'relative/attachments';
        if (kind === 'symlink') {
          const link = join(test.home, 'link'); fs.symlinkSync(test.input.agentAttachmentsRoot, link);
          test.input.agentAttachmentsRoot = link;
        }
        if (kind === 'weak-root') fs.chmodSync(test.input.agentAttachmentsRoot, 0o777);
        if (kind === 'symlink-app' || kind === 'weak-app') {
          const app = join(test.input.agentAttachmentsRoot, caller.requestLarkAppId);
          if (kind === 'symlink-app') fs.symlinkSync(test.input.exportRoot, app);
          else { fs.mkdirSync(app, { mode: 0o700 }); fs.chmodSync(app, 0o777); }
        }
        if (kind === 'symlink-export-root' || kind === 'weak-export-root') {
          const bucket = dirname(dirname(test.outbound));
          fs.mkdirSync(bucket, { recursive: true, mode: 0o700 });
          const exportDirectory = join(bucket, 'data-mcp-exports');
          if (kind === 'symlink-export-root') fs.symlinkSync(test.input.exportRoot, exportDirectory);
          else { fs.mkdirSync(exportDirectory, { mode: 0o700 }); fs.chmodSync(exportDirectory, 0o755); }
        }
        failed(await prepareQueryExcelExport(test.input)); assert.equal(test.calls(), 0);
      });
    }

    await check('service path outside configured outbox is rejected', async () => {
      const test = setup();
      const outside = join(test.home, 'outside.xlsx'); fs.writeFileSync(outside, bytes, { mode: 0o600 });
      test.body.file.path = outside;
      failed(await prepareQueryExcelExport(test.input)); noStaged(test);
    });

    for (const target of ['file', 'receipt']) await check(`service ${target} symlink rejected`, async () => {
      const test = setup();
      const path = target === 'file' ? test.body.file.path : test.body.receipt.path;
      fs.renameSync(path, `${path}.original`); fs.symlinkSync(`${path}.original`, path);
      failed(await prepareQueryExcelExport(test.input)); noStaged(test);
    });

    for (const target of ['file', 'receipt']) await check(`service ${target} FIFO fails without blocking`, async () => {
      const test = setup();
      const path = target === 'file' ? test.body.file.path : test.body.receipt.path;
      fs.unlinkSync(path);
      const fifo = spawnSync('mkfifo', ['-m', '600', path], { encoding: 'utf8', timeout: 3000 });
      assert.equal(fifo.status, 0, fifo.stderr);
      const started = Date.now();
      failed(await prepareQueryExcelExport(test.input));
      assert(Date.now() - started < 2000); noStaged(test);
    });

    await check('outbound inode replacement during execute is denied', async () => {
      const test = setup();
      let release;
      test.input.execute = () => new Promise(resolveBody => { release = () => resolveBody(test.body); });
      const pending = prepareQueryExcelExport(test.input);
      assert.equal(typeof release, 'function');
      fs.renameSync(test.outbound, `${test.outbound}.old`); fs.mkdirSync(test.outbound, { mode: 0o700 });
      release(); failed(await pending); noStaged(test);
    });

    await check('outbound symlink replacement during execute is denied', async () => {
      const test = setup();
      let release;
      test.input.execute = () => new Promise(resolveBody => { release = () => resolveBody(test.body); });
      const pending = prepareQueryExcelExport(test.input);
      fs.renameSync(test.outbound, `${test.outbound}.old`); fs.symlinkSync(`${test.outbound}.old`, test.outbound);
      release(); failed(await pending);
      assert.deepEqual(fs.readdirSync(`${test.outbound}.old`), []);
    });

    await check('attachments root becoming writable during execute is denied', async () => {
      const test = setup();
      test.input.execute = async () => {
        fs.chmodSync(test.input.agentAttachmentsRoot, 0o777);
        return test.body;
      };
      failed(await prepareQueryExcelExport(test.input)); noStaged(test);
    });

    await check('caller identity mutation during execute cannot change reserved principal', async () => {
      const test = setup();
      test.input.execute = async () => {
        test.input.caller.requestUserUnionId = 'on_foreign';
        test.receipt.union_id = 'on_foreign'; test.persist();
        return test.body;
      };
      failed(await prepareQueryExcelExport(test.input)); noStaged(test);
    });

    await check('caller openId mutation cannot redirect the creator bucket', async () => {
      const test = setup(schedule);
      test.input.execute = async () => {
        test.input.caller.requestUserOpenId = 'ou_foreign';
        return test.body;
      };
      const result = decode(await prepareQueryExcelExport(test.input));
      assert.equal(result.status, 'ready');
      assert.equal(dirname(result.path), test.outbound);
      assert(result.path.includes(`/u/${caller.requestUserOpenId}/`));
      assert(!fs.existsSync(join(test.input.agentAttachmentsRoot, caller.requestLarkAppId, 'u', 'ou_foreign')));
    });

    await check('caller app mutation cannot substitute receipt or bucket', async () => {
      const test = setup(schedule);
      test.input.execute = async () => {
        test.input.caller.requestLarkAppId = 'cli_foreign';
        test.receipt.lark_app_id = 'cli_foreign'; test.persist();
        return test.body;
      };
      failed(await prepareQueryExcelExport(test.input)); noStaged(test);
      assert(!fs.existsSync(join(test.input.agentAttachmentsRoot, 'cli_foreign')));
    });

    await check('SQL mutation during execute cannot substitute the reserved request', async () => {
      const test = setup();
      test.input.execute = async () => {
        test.input.args.sql = 'SELECT foreign_value';
        test.receipt.requested_sql_sha256 = hash(test.input.args.sql); test.persist();
        return test.body;
      };
      failed(await prepareQueryExcelExport(test.input)); noStaged(test);
    });

    await check('concurrent same plan executes once and restart cannot replay', async () => {
      const test = setup();
      let release;
      let calls = 0;
      test.input.execute = () => { calls++; return new Promise(resolveBody => { release = () => resolveBody(test.body); }); };
      const pending = prepareQueryExcelExport(test.input);
      const other = await Promise.all(Array.from({ length: 8 }, () => prepareQueryExcelExport(test.input)));
      for (const result of other) assert.equal(decode(result).error_code, 'export_delivery_state_unconfirmed');
      assert.equal(calls, 1);
      await restart(test);
      release(); assert.equal(decode(await pending).status, 'ready');
      await restart(test);
      assert.equal(fs.readdirSync(test.outbound).length, 1);
    });

    await check('failed execution stays reserved across restart without file or delivery envelope', async () => {
      const test = setup();
      test.input.execute = async () => ({ status: 'failed', error_code: 'query_failed',
        rows: [canary], file: test.body.file, receipt: test.body.receipt });
      failed(await prepareQueryExcelExport(test.input)); noStaged(test); await restart(test);
    });

    await check('partial reservation write fails before execute and remains fenced after restart', async () => {
      const test = setup();
      let ledgerFd;
      let triggered = false;
      const result = await withFsFault({
        openSync: original => (path, ...rest) => {
          const fd = original(path, ...rest);
          if (typeof path === 'string' && path.includes('/export-attempts-v1/') && path.endsWith('.json')) ledgerFd = fd;
          return fd;
        },
        writeFileSync: original => (fd, value, ...rest) => {
          if (ledgerFd !== undefined && fd === ledgerFd) {
            triggered = true; original(fd, value.slice(0, 5));
            throw Object.assign(new Error('synthetic_ledger_partial_write'), { code: 'ENOSPC' });
          }
          return original(fd, value, ...rest);
        },
      }, () => prepareQueryExcelExport(test.input));
      assert(triggered); failed(result); assert.equal(test.calls(), 0); noStaged(test); await restart(test);
    });

    await check('staging open failure returns no local link and preserves reservation', async () => {
      const test = setup();
      const result = await withFsFault({ openSync: original => (path, ...rest) => {
        if (typeof path === 'string' && path.startsWith(test.outbound + '/') && path.endsWith('.xlsx')) {
          throw Object.assign(new Error('synthetic_full_disk'), { code: 'ENOSPC' });
        }
        return original(path, ...rest);
      } }, () => prepareQueryExcelExport(test.input));
      failed(result); noStaged(test); await restart(test);
    });

    for (const fault of ['partial-write', 'fsync']) await check(`staging ${fault} cleans partial output`, async () => {
      const test = setup();
      let targetFd;
      let triggered = false;
      const result = await withFsFault({
        openSync: original => (path, ...rest) => {
          const fd = original(path, ...rest);
          if (typeof path === 'string' && path.startsWith(test.outbound + '/') && path.endsWith('.xlsx')) targetFd = fd;
          return fd;
        },
        ...(fault === 'partial-write' ? { writeFileSync: original => (fd, value, ...rest) => {
          if (targetFd !== undefined && fd === targetFd) {
            triggered = true; original(fd, value.subarray(0, 5));
            throw Object.assign(new Error('synthetic_partial_write'), { code: 'ENOSPC' });
          }
          return original(fd, value, ...rest);
        } } : { fsyncSync: original => fd => {
          if (targetFd !== undefined && fd === targetFd) {
            triggered = true; throw Object.assign(new Error('synthetic_fsync'), { code: 'EIO' });
          }
          return original(fd);
        } }),
      }, () => prepareQueryExcelExport(test.input));
      assert(triggered); failed(result); noStaged(test); await restart(test);
    });

    await check('isolated inode-guard mutation is caught without changing main source', async () => {
      const sourcePath = resolve(dirname(script), '../src/mcp/query-excel-export.js');
      const original = fs.readFileSync(sourcePath, 'utf8');
      const sourceDigest = hash(original);
      const guard = "if (current.dev !== outboundStat.dev || current.ino !== outboundStat.ino) throw new Error('export_directory_changed');";
      assert.equal(original.split(guard).length, 2, 'inode guard seam changed; update isolated mutation');
      const copy = join(root, 'mutant'); fs.mkdirSync(copy, { mode: 0o700 });
      for (const dependency of ['user-failure-delivery.js', 'scheduled-caller.js']) fs.copyFileSync(resolve(dirname(sourcePath), dependency), join(copy, dependency));
      fs.writeFileSync(join(copy, 'package.json'), '{"type":"module"}', { mode: 0o600 });
      const mutantPath = join(copy, 'query-excel-export.js');
      fs.writeFileSync(mutantPath, original.replace(guard, ''), { mode: 0o600 });
      const mutant = await import(pathToFileURL(mutantPath).href);
      const test = setup();
      let release;
      test.input.execute = () => new Promise(resolveBody => { release = () => resolveBody(test.body); });
      const pending = mutant.prepareQueryExcelExport(test.input);
      fs.renameSync(test.outbound, `${test.outbound}.old`); fs.mkdirSync(test.outbound, { mode: 0o700 });
      release();
      const result = await pending;
      assert.throws(() => failed(result), assert.AssertionError);
      assert.equal(decode(result).status, 'ready');
      assert.equal(hash(fs.readFileSync(sourcePath)), sourceDigest, 'production source was changed');
      console.log('MUTATION inode replacement oracle rejected mutant ready result; production SHA unchanged');
    });

    const guardProbes = [
      {
        name: 'protected agent handoff refusal',
        remove: ' || (agentHandoff && protectedDelivery)',
        probes: [async prepare => {
          const test = setup();
          const result = await prepare({ ...test.input, protectedDelivery: true,
            caller: { ...test.input.caller, hostCapabilities: ['result_delivery_v1', 'result_delivery_receipt_only_v1'] } });
          failed(result);
          assert.equal(decode(result).error_code, 'export_host_identity_required');
          assert.equal(test.calls(), 0);
          noStaged(test);
        }],
      },
      {
        name: 'scheduled sender enum',
        remove: "    && (!agentHandoff || ['user', 'bot'].includes(caller.senderType))\n",
        probes: ['app', undefined].map(senderType => async prepare => {
          const test = setup({ ...schedule, senderType });
          failed(await prepare(test.input)); assert.equal(test.calls(), 0);
        }),
      },
      {
        name: 'caller and args snapshots',
        remove: '  caller = caller ? { ...caller, hostCapabilities: caller.hostCapabilities ? [...caller.hostCapabilities] : [] } : caller;\n  args = args ? { ...args } : args;\n',
        probes: [
          async prepare => {
            const test = setup();
            test.input.execute = async () => {
              test.input.caller.requestUserUnionId = 'on_foreign';
              test.receipt.union_id = 'on_foreign'; test.persist(); return test.body;
            };
            failed(await prepare(test.input)); noStaged(test);
          },
          async prepare => {
            const test = setup();
            test.input.execute = async () => {
              test.input.args.sql = 'SELECT foreign_value';
              test.receipt.requested_sql_sha256 = hash(test.input.args.sql); test.persist(); return test.body;
            };
            failed(await prepare(test.input)); noStaged(test);
          },
          async prepare => {
            const test = setup(schedule);
            test.input.execute = async () => {
              test.input.caller.requestUserOpenId = 'ou_foreign'; return test.body;
            };
            const result = decode(await prepare(test.input));
            assert.equal(result.status, 'ready'); assert.equal(dirname(result.path), test.outbound);
            assert(!fs.existsSync(join(test.input.agentAttachmentsRoot, caller.requestLarkAppId, 'u', 'ou_foreign')));
          },
        ],
      },
      {
        name: 'full agent path revalidation',
        remove: "  if (agentAttachmentsRoot && agentExportDirectory(agentAttachmentsRoot, caller, sessionId) !== outbound) throw new Error('export_directory_changed');\n",
        probes: [async prepare => {
          const test = setup();
          test.input.execute = async () => {
            fs.chmodSync(test.input.agentAttachmentsRoot, 0o777); return test.body;
          };
          failed(await prepare(test.input)); noStaged(test);
        }],
      },
    ];
    for (const guard of guardProbes) await check(`isolated ${guard.name} mutation and exact restoration`, async () => {
      const sourcePath = resolve(dirname(script), '../src/mcp/query-excel-export.js');
      const original = fs.readFileSync(sourcePath, 'utf8');
      assert.equal(original.split(guard.remove).length, 2, `${guard.name} mutation seam changed`);
      const copy = join(root, `mutant-${randomUUID()}`); fs.mkdirSync(copy, { mode: 0o700 });
      for (const dependency of ['user-failure-delivery.js', 'scheduled-caller.js']) fs.copyFileSync(resolve(dirname(sourcePath), dependency), join(copy, dependency));
      fs.writeFileSync(join(copy, 'package.json'), '{"type":"module"}', { mode: 0o600 });
      const mutantPath = join(copy, 'query-excel-export.js');
      try {
        fs.writeFileSync(mutantPath, original.replace(guard.remove, ''), { mode: 0o600 });
        const mutant = await import(pathToFileURL(mutantPath).href);
        for (const probe of guard.probes) await assert.rejects(() => probe(mutant.prepareQueryExcelExport), assert.AssertionError);
      } finally {
        fs.writeFileSync(mutantPath, original, { mode: 0o600 });
        assert.deepEqual(fs.readFileSync(mutantPath), Buffer.from(original));
        assert.equal(hash(fs.readFileSync(sourcePath)), hash(original), 'production source was changed');
      }
      const restored = await import(`${pathToFileURL(mutantPath).href}?restored=1`);
      for (const probe of guard.probes) await probe(restored.prepareQueryExcelExport);
      console.log(`MUTATION ${guard.name}: ${guard.probes.length}/${guard.probes.length} oracles red; restored green; production SHA unchanged`);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(`single export adversarial: ${cases - failures.length}/${cases} passed; synthetic bytes only, no provider sends or sandbox claim`);
  if (failures.length) process.exitCode = 1;
}
