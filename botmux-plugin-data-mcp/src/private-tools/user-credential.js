import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readPrivateFile } from '../mcp/private-paths.js';

const fail = code => new Error(`protected_tool_${code}`);
const shape = (value, prefix) => typeof value === 'string' && new RegExp(`^${prefix}[A-Za-z0-9_-]{4,128}$`).test(value);

export async function loadBotmuxUserDependencies(config) {
  const bytes = readPrivateFile(config.privateHome, config.libraryFile, 16 * 1024 * 1024);
  if (createHash('sha256').update(bytes).digest('hex') !== config.librarySha256) throw fail('host_library_unavailable');
  // A versioned, bundled copy lives in the existing host-only plugin directory.
  // Never import an operator workspace or its mutable runtime dependencies.
  let deps;
  try { deps = await import(pathToFileURL(join(config.privateHome, config.libraryFile)).href); }
  catch { throw fail('host_library_unavailable'); }
  for (const fn of [deps.load, deps.register, deps.token, deps.authState, deps.resolve, deps.native]) {
    if (typeof fn !== 'function') throw fail('host_library_unavailable');
  }
  return deps;
}

// Only the explicitly configured trusted helper loads installed host libraries.
// No token file scan, legacy user selection, owner fallback or machine login.
export async function openBotmuxUserLease(config, caller, deadlineMs, deps, now = Date.now, signal) {
  if (!shape(caller?.appId, 'cli_') || !shape(caller?.openId, 'ou_') || !shape(caller?.unionId, 'on_')
    || !shape(caller?.turnId, 'om_') || typeof caller.sessionId !== 'string' || !caller.sessionId
    || !config.allowedAppIds.includes(caller.appId) || !Number.isFinite(deadlineMs) || deadlineMs <= now()) throw fail('identity_required');
  const readConfig = () => deps.load().find(bot => bot.larkAppId === caller.appId);
  const cfg = readConfig(), mode = config.resourceIdentity ?? 'user';
  if (!['user', 'bot'].includes(mode)) throw fail('configuration_invalid');
  if (!cfg || cfg.apiOnly || cfg.protectedResults !== true || cfg.larkToolBinding === false
    || ![true, 'oncall'].includes(cfg.sandbox) || mode === 'user' && deps.native(cfg.triggerUserAuth)) throw fail('user_policy_denied');
  if ((cfg.brand ?? 'feishu') !== (config.brand ?? 'feishu')) throw fail('configuration_invalid');
  // Bound authority before async lookups: the task deadline is not a lease,
  // and waiting for a credential must not extend the original short lease.
  const leaseDeadlineMs = Math.min(deadlineMs, now() + 120_000);
  const policy = JSON.stringify(cfg);
  const check = () => {
    if (signal?.aborted || now() >= deadlineMs || JSON.stringify(readConfig()) !== policy) throw fail('authority_revoked');
    if (now() >= leaseDeadlineMs) throw fail('deadline');
  };
  check(); deps.register(cfg);
  const brand = cfg.brand ?? 'feishu';
  let scopes;
  let resolved;
  if (mode === 'bot') {
    if (typeof deps.tenant !== 'function' || typeof deps.confirm !== 'function') throw fail('resource_authority_required');
    const allowed = await deps.confirm({ action: 'check', caller: { ...caller }, deadlineMs: leaseDeadlineMs }, signal);
    check(); if (allowed !== true) throw fail('authority_revoked');
    const credential = await deps.tenant(cfg.larkAppId);
    resolved = { ok: true, appId: cfg.larkAppId, credential, issuer: 'bot' };
  } else resolved = await deps.resolve({ bot: cfg, openId: caller.openId, sessionId: caller.sessionId,
    turnId: caller.turnId, delegated: false,
    botAppToken: async openId => {
      check(); if (openId !== caller.openId) throw fail('identity_required');
      if (typeof deps.scopedToken === 'function') {
        const value = await deps.scopedToken(cfg.larkAppId, cfg.larkAppSecret, brand, openId, signal);
        scopes = value?.scopes; return value?.accessToken ?? null;
      }
      return deps.token(cfg.larkAppId, cfg.larkAppSecret, brand, openId, signal);
    } });
  check();
  if (!resolved?.ok || !shape(resolved.appId, 'cli_') || typeof resolved.credential !== 'string'
    || !resolved.credential || /[\r\n\0]/u.test(resolved.credential)) throw fail('user_authorization_required');
  if (resolved.issuer !== 'platform' && resolved.appId !== cfg.larkAppId) throw fail('identity_required');
  const localState = mode === 'bot' || resolved.issuer === 'platform' ? null : deps.authState(cfg.larkAppId, brand, caller.openId);
  const tokenExpiry = localState?.expiresAt ? Date.parse(localState.expiresAt) : Infinity;
  const expiry = Math.min(leaseDeadlineMs, Number.isFinite(tokenExpiry) ? tokenExpiry : Infinity);
  const assertAuthority = () => {
    check(); if (now() >= expiry) throw fail('deadline');
    if (mode === 'user' && resolved.issuer !== 'platform') {
      if (deps.authState(cfg.larkAppId, brand, caller.openId)?.state !== 'authorized') throw fail('authority_revoked');
    }
  };
  assertAuthority();
  const operationAuthority = typeof deps.confirm === 'function' ? async input => {
    assertAuthority();
    if (!input || !['check', 'confirm'].includes(input.action)) throw fail('invalid_request');
    const allowed = await deps.confirm({ ...input, caller: { appId: caller.appId, sessionId: caller.sessionId,
      openId: caller.openId, unionId: caller.unionId, turnId: caller.turnId }, deadlineMs: expiry }, signal);
    assertAuthority();
    if (typeof allowed !== 'boolean') throw fail('confirmation_unavailable');
    return allowed;
  } : undefined;
  return { mode, appId: resolved.appId, credential: resolved.credential, expiresAt: expiry, assertAuthority,
    ...(operationAuthority ? { operationAuthority } : {}),
    ...(resolved.issuer !== 'platform' && Array.isArray(scopes) ? { scopes } : {}) };
}

if (process.env.DATA_MCP_PRIVATE_AUTH_HELPER === '1' && process.send) {
  const parent = process.ppid, abort = new AbortController();
  let timer, monitor;
  const reply = value => { if (process.connected) process.send(value); };
  const close = () => { abort.abort(); clearTimeout(timer); clearInterval(monitor); process.exit(77); };
  process.on('disconnect', close); process.on('SIGTERM', close); process.on('SIGINT', close);
  process.once('message', async message => {
    try {
      if (message?.type !== 'grant' || !message.config || message.config.authSource !== 'botmux-user') throw fail('invalid_request');
      timer = setTimeout(close, Math.max(1, message.deadlineMs - Date.now()));
      const deps = await loadBotmuxUserDependencies(message.config);
      const lease = await openBotmuxUserLease(message.config, message.caller, message.deadlineMs, deps, Date.now, abort.signal);
      if (process.ppid !== parent || !process.connected || abort.signal.aborted) return close();
      reply({ type: 'grant', appId: lease.appId, credential: lease.credential, expiresAt: lease.expiresAt, scopes: lease.scopes, mode: lease.mode,
        operationAuthority: typeof lease.operationAuthority === 'function' });
      process.on('message', async input => {
        if (input?.type !== 'operation' || typeof input.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.requestId)
          || typeof lease.operationAuthority !== 'function') return;
        try {
          if (Buffer.byteLength(JSON.stringify(input.request)) > 32_768) throw fail('invalid_request');
          const allowed = await lease.operationAuthority(input.request);
          reply({ type: 'operation_result', requestId: input.requestId, ok: true, allowed });
        } catch { reply({ type: 'operation_result', requestId: input.requestId, ok: false }); }
      });
      monitor = setInterval(() => {
        try { if (process.ppid !== parent || !process.connected) throw fail('authority_revoked'); lease.assertAuthority(); }
        catch { reply({ type: 'revoked' }); close(); }
      }, 100);
    } catch (error) {
      const value = { type: 'error', code: /^protected_tool_[a-z_]+$/.test(error?.message) ? error.message : 'protected_tool_user_authorization_unavailable' };
      if (process.connected) process.send(value, close); else close();
    }
  });
}
