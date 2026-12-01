import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateToolBroker, privateToolForCurrentCall, privateToolCaller,
  validatePrivateToolConfiguration, validatePrivateLarkGrant, PRIVATE_LARK_CAPABILITY } from '../src/mcp/private-lark-tools.js';
import { executePrivateLarkTool } from '../src/mcp/private-lark-executor.js';
const root = mkdtempSync(join(tmpdir(), 'private-lark-components-'));
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { resolve, promise }; };
const config = validatePrivateToolConfiguration({ version: 1, platformUrl: 'https://platform.invalid', machineId: 'fixture-machine', machineToken: 'fixture-machine-secret',
  cliBinary: '/bin/echo', allowedAppIds: ['cli_fixture'], brand: 'feishu' });
const caller = { requestUserOpenId: 'ou_fixture', requestUserUnionId: 'on_fixture', requestLarkAppId: 'cli_fixture', senderType: 'user', sessionId: 'session-fixture', turnId: 'om_fixture', dispatchAttempt: 1 };
const principal = { type: 'human', openId: caller.requestUserOpenId, unionId: caller.requestUserUnionId, appId: caller.requestLarkAppId, turnId: caller.turnId, verifiedEmail: 'fixture@example.invalid', dispatchAttempt: 1 };
const request = (n, overrides = {}) => ({ id: n, params: { _meta: { botmuxTrustedCaller: { ...caller, ...overrides }, botmuxTrustedPrincipal: { ...principal, turnId: overrides.turnId || principal.turnId }, botmuxGrantedCapabilities: [PRIVATE_LARK_CAPABILITY] } } });
const grant = () => ({ appId: 'cli_platform', credential: 'fixture-user-secret', expiresAt: Date.now() + 60_000 });
const invocation = (callId) => ({ callId, args: ['sheets', '+cells-replace', '--replacement', 'fixture'], deadlineMs: Date.now() + 10_000 });
const rootHelp = 'Usage:\n  lark-cli [command]\nAvailable Commands:\n  sheets  Sheets\n  api  API\nFlags:\n  --help  Help\n  --profile string  Profile\n';
const sheetsHelp = 'Usage:\n  lark-cli sheets [command]\nAvailable Commands:\n  +cells-replace  Replace\nFlags:\n  --help  Help\n';
const leafHelp = 'Usage:\n  lark-cli sheets +cells-replace\nRisk: write\nFlags:\n  --replacement string  Value\n  --jq string  Filter\n  --as string  Identity\n  --help  Help\n';
const readHelp = command => command.length === 0 ? rootHelp : command.length === 1 ? sheetsHelp : leafHelp;
let executors = 0;
const fakeExecute = async input => { input.assertAuthority(); const identity = await input.credential(); input.assertAuthority(); assert.equal(identity.credential, 'fixture-user-secret'); input.record('running'); executors++; input.record('completed'); return { exitCode: 0, stdout: '{}', stderr: '', effectsPossible: true }; };
const broker = (overrides = {}) => createPrivateToolBroker({ configuration: Promise.resolve(config), sessionId: caller.sessionId, pluginHome: root, mode: () => 'dual', grant: async () => grant(), execute: fakeExecute, ...overrides });
try {
  assert.throws(() => validatePrivateToolConfiguration({ ...config, version: 1, platformUrl: 'http://platform.invalid' }), /configuration_invalid/);
  assert.equal(privateToolCaller(request(1).params._meta, caller.sessionId, config).unionId, caller.requestUserUnionId);
  for (const patch of [{ senderType: 'bot' }, { source: 'schedule_creator' }, { requestUserUnionId: 'on_foreign' }, { requestLarkAppId: 'cli_foreign' }, { sessionId: 'foreign' }]) {
    assert.equal(privateToolCaller(request(1, patch).params._meta, caller.sessionId, config), null);
  }
  const noGrant = request(1); noGrant.params._meta.botmuxGrantedCapabilities = [];
  assert.equal(privateToolCaller(noGrant.params._meta, caller.sessionId, config), null);
  const badPrincipal = request(1); badPrincipal.params._meta.botmuxTrustedPrincipal.dispatchAttempt = 2;
  assert.equal(privateToolCaller(badPrincipal.params._meta, caller.sessionId, config), null);
  const rawGrant = { ok: true, tool: 'lark-cli', unionId: caller.requestUserUnionId, expiresAt: Date.now() + 30_000, variables: { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture-user-secret' } };
  assert.equal(validatePrivateLarkGrant(rawGrant, { unionId: caller.requestUserUnionId }).appId, 'cli_platform');
  for (const patch of [{ unionId: 'on_foreign' }, { tool: 'other' }, { expiresAt: 1 }, { variables: { ...rawGrant.variables, EXTRA_SECRET: 'fixture' } }]) {
    assert.throws(() => validatePrivateLarkGrant({ ...rawGrant, ...patch }, { unionId: caller.requestUserUnionId }), /grant_invalid/);
  }
  await broker({ configuration: Promise.resolve(null) }).run(request(2), async () => assert.equal(privateToolForCurrentCall(), undefined));
  await broker({ mode: () => 'single' }).run(request(3), async () => assert.equal(privateToolForCurrentCall(), undefined));
  const b = broker(); const call = invocation('same-call');
  await b.run(request(4), async () => {
    const invoke = privateToolForCurrentCall(); const before = executors;
    const [one, two] = await Promise.all([invoke(call), invoke(call)]);
    assert.deepEqual(one, two); assert.equal(one.exitCode, 0); assert.equal(executors, before + 1);
    assert.match((await invoke({ ...call, args: ['sheets', '--help'] })).stderr, /conflict/);
  });
  const beforeReplay = executors;
  await broker().run(request(5), async () => {
    const result = await privateToolForCurrentCall()(call);
    assert.equal(result.exitCode, 77); assert.equal(result.effectsPossible, true); assert.match(result.stderr, /already_attempted/);
  });
  assert.equal(executors, beforeReplay);
  {
    const configWait = deferred(), b = broker({ configuration: configWait.promise });
    const pending = b.run(request(6), async () => assert.fail('cancelled startup entered handler'));
    b.cancel(6); configWait.resolve(config); await assert.rejects(pending, /authority_revoked/);
  }
  {
    const wait = deferred(), b = broker({ grant: () => wait.promise }); let entered = false;
    const pending = b.run(request(7), async () => { entered = true; return privateToolForCurrentCall()(invocation('cancel-grant')); });
    while (!entered) await Promise.resolve(); await Promise.resolve();
    const before = executors; b.cancel(7); wait.resolve(grant()); const result = await pending;
    assert.equal(result.exitCode, 77); assert.equal(result.effectsPossible, false); assert.equal(executors, before);
  }
  {
    const wait = deferred(), b = broker({ grant: () => wait.promise }); let started = false;
    const first = b.run(request(8), async () => { started = true; return privateToolForCurrentCall()(invocation('old-turn')); });
    while (!started) await Promise.resolve(); await Promise.resolve();
    const before = executors; await b.run(request(9, { turnId: 'om_second' }), async () => {}); wait.resolve(grant());
    assert.equal((await first).effectsPossible, false); assert.equal(executors, before);
  }
  {
    let credentialCalls = 0, runCalls = 0;
    const options = { scratchRoot: join(root, 'executor-scratch'), binding: { realBinary: '/bin/echo', appId: 'cli_fixture', brand: 'feishu' }, readHelp, assertAuthority() {},
      credential: async () => { credentialCalls++; return grant(); }, run: async () => { runCalls++; return { exitCode: 0, stdout: '{}', stderr: '' }; } };
    for (const extra of [['--as', 'bot'], ['--profile', 'foreign'], ['--jq', 'env'], ['--jq', '"x \\(env)"']]) {
      await assert.rejects(executePrivateLarkTool({ ...options, request: { ...invocation('validate'), args: [...invocation('validate').args, ...extra] } }));
    }
    assert.equal(credentialCalls, 0); assert.equal(runCalls, 0);
    let scratch;
    const content = Buffer.from('{"n":"9007199254740993.01"}');
    const result = await executePrivateLarkTool({ ...options,
      request: { ...invocation('file'), args: ['sheets', '+cells-replace', '--replacement', '__botmux_file_3__'], files: [{ index: 3, name: 'request.json', prefix: '@', data: content.toString('base64') }] },
      run: async (_binary, args, env, cwd) => { scratch = cwd;
        assert.deepEqual(readFileSync(args[3].slice(1)), content); assert.deepEqual(args.slice(-2), ['--as', 'user']);
        assert.equal(env.LARKSUITE_CLI_USER_ACCESS_TOKEN, 'fixture-user-secret');
        assert.equal(Object.values(env).includes(config.machineToken), false); assert.equal(env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN, undefined);
        return { exitCode: 0, stdout: '{}', stderr: '' }; } });
    assert.equal(result.effectsPossible, true); assert.equal(existsSync(scratch), false);
  }
  {
    const apiHelp='Usage:\n  lark-cli api <method> <path>\nRisk: write\nFlags:\n  --help  Help\n  --json  JSON\n';
    let granted=0;
    const options={scratchRoot:join(root,'compat-scratch'),binding:{realBinary:'/bin/echo',appId:'cli_fixture',brand:'feishu'},readHelp:command=>command.length===0?rootHelp:apiHelp,assertAuthority(){},credential:async()=>{granted++;return grant();},run:async(_bin,args,env)=>{assert(!args.includes('--as'));assert.equal(env.LARKSUITE_CLI_USER_ACCESS_TOKEN,'fixture-user-secret');return {exitCode:0,stdout:'{}',stderr:''};}};
    const readResult=await executePrivateLarkTool({...options,request:{...invocation('native-without-as'),args:['api','GET','/open-apis/authen/v1/user_info','--as','user']}});
    assert.equal(readResult.effectsPossible,false);
    const failedRead=await executePrivateLarkTool({...options,run:async()=>({exitCode:1,stdout:'{\"code\":99991679}',stderr:''}),request:{...invocation('read-permission-failure'),args:['api','GET','/open-apis/drive/v1/files','--as','user']}});
    assert.equal(failedRead.effectsPossible,false);
    assert.equal(granted,2);
    for(const [method,path] of [['POST','/open-apis/authen/v1/user_info'],['GET','/open-apis/authen/v2/oauth/token'],['POST','/open-apis/auth/v3/app_access_token/internal']])await assert.rejects(executePrivateLarkTool({...options,request:{...invocation('denied-auth'),args:['api',method,path,'--as','user']}}),/credential_operation_denied/);
    assert.equal(granted,2);
  }
  {
    for (const filtered of [false, true]) {
      let diagnostic;
      await executePrivateLarkTool({ request: { ...invocation('safe-diagnostic-'+filtered), args: ['sheets','+cells-replace','--replacement','component', ...(filtered?['--jq','{code: .code}']:[])] },
        scratchRoot:join(root,'diagnostic-scratch'),binding:{realBinary:'/bin/echo',appId:'cli_fixture',brand:'feishu'},readHelp,
        assertAuthority(){},credential:async()=>grant(),record(status,value){if(status==='completed')diagnostic=value;},
        run:async()=>({exitCode:1,stdout:'{"code":50123,"data":"component-private-body"}',stderr:'component-private-stderr'}) });
      assert.equal(diagnostic.exitCode,1);assert.equal(diagnostic.providerCode,filtered?undefined:50123);
      assert(!JSON.stringify(diagnostic).includes('component-private'));
    }
  }
  console.log('private tool components passed: caller/grant binding, opt-in, replay ledger, cancellation/new-turn, CLI identity/jq/file/environment isolation');
} finally { rmSync(root, { recursive: true, force: true }); }
