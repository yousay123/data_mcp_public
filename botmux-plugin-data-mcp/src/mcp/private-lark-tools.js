import { AsyncLocalStorage } from 'node:async_hooks';
import { Socket } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { executePrivateLarkTool } from './private-lark-executor.js';
import { requestBotmuxUserGrant } from './private-botmux-user-grant.js';
import { readPrivateFile } from './private-paths.js';
import {createToolDiagnosticSink,emitToolDiagnostic,toolFailureDiagnostic} from './private-tool-diagnostic.js';

export const PRIVATE_LARK_CAPABILITY = 'data-mcp.lark-tools.v1';
export const privateToolContext = new AsyncLocalStorage();
const failure = code => new Error(`protected_tool_${code}`);
const id = (value, prefix) => typeof value === 'string' && new RegExp(`^${prefix}[A-Za-z0-9_-]{4,128}$`).test(value);
const safeText = value => typeof value === 'string' && value.length > 0 && !/[\x00-\x20]/u.test(value);

export function validatePrivateToolConfiguration(raw) {
  if (raw?.authSource === 'botmux-user') {
    if (!['user', 'bot'].includes(raw.resourceIdentity ?? 'user') || raw.version !== 1 || !/^[a-f0-9]{64}$/.test(raw.librarySha256 ?? '')
      || raw.libraryFile !== `botmux-user-library-${raw.librarySha256}.mjs`
      || typeof raw.registryPath !== 'string' || !raw.registryPath.startsWith('/') || /[\x00-\x1f]/u.test(raw.registryPath)
      || typeof raw.cliBinary !== 'string' || !raw.cliBinary.startsWith('/') || /[\x00-\x1f]/u.test(raw.cliBinary)
      || !Array.isArray(raw.allowedAppIds) || !raw.allowedAppIds.length || raw.allowedAppIds.some(app => !id(app, 'cli_'))
      || !['feishu', 'lark'].includes(raw.brand ?? 'feishu') || raw.machineToken || raw.machineId || raw.platformUrl) throw failure('configuration_invalid');
    if ((raw.guardedCliFile !== undefined || raw.guardedCliSha256 !== undefined)
      && (typeof raw.guardedCliFile !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,179}$/.test(raw.guardedCliFile)
        || ['.', '..'].includes(raw.guardedCliFile) || !/^[a-f0-9]{64}$/.test(raw.guardedCliSha256 || ''))) throw failure('configuration_invalid');
    return Object.freeze({ version: 1, authSource: 'botmux-user', libraryFile: raw.libraryFile, librarySha256: raw.librarySha256, registryPath: raw.registryPath,
      resourceIdentity: raw.resourceIdentity ?? 'user', cliBinary: raw.cliBinary, allowedAppIds: Object.freeze([...raw.allowedAppIds]), brand: raw.brand ?? 'feishu',
      ...(raw.guardedCliFile ? { guardedCliFile: raw.guardedCliFile, guardedCliSha256: raw.guardedCliSha256 } : {}) });
  }
  if (!raw || raw.version !== 1 || !safeText(raw.machineToken) || !safeText(raw.machineId)
    || typeof raw.cliBinary !== 'string' || !raw.cliBinary.startsWith('/') || /[\x00-\x1f]/u.test(raw.cliBinary)
    || !Array.isArray(raw.allowedAppIds) || !raw.allowedAppIds.length || raw.allowedAppIds.some(app => !id(app, 'cli_'))
    || !['feishu', 'lark'].includes(raw.brand ?? 'feishu')) throw failure('configuration_invalid');
  let url;
  try { url = new URL(raw.platformUrl); } catch { throw failure('configuration_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw failure('configuration_invalid');
  return Object.freeze({ platformUrl: url.origin, machineToken: raw.machineToken, machineId: raw.machineId,
    cliBinary: raw.cliBinary, allowedAppIds: Object.freeze([...raw.allowedAppIds]), brand: raw.brand ?? 'feishu' });
}

// Existing Botmux one-shot fd protocol. No auth-store, platform.json, environment
// token or model-authored path fallback. Deployment must explicitly provision it.
export function readPrivateToolConfiguration(env = process.env) {
  // Nonsecret operator opt-in in the existing host-only plugin descriptor.
  // Local mode reuses the installed host's per-person resolver in a trusted
  // private helper; it never exports the resolver's token into the session.
  let configured = env.DATA_MCP_PRIVATE_LARK_CONFIG;
  if (!configured && env.BOTMUX_PLUGIN_HOME) {
    try {
      const text = readPrivateFile(join(env.BOTMUX_PLUGIN_HOME, 'private'), 'mcp.json', 65_536).toString('utf8');
      configured = JSON.parse(text)?.server?.env?.DATA_MCP_PRIVATE_LARK_CONFIG;
    } catch (error) { if (error.code !== 'ENOENT') return Promise.resolve(null); }
  }
  if (configured !== undefined) {
    try {
      if (typeof configured !== 'string' || Buffer.byteLength(configured) > 8_192) throw failure('configuration_invalid');
      const value = validatePrivateToolConfiguration(JSON.parse(configured));
      return Promise.resolve(value.authSource === 'botmux-user' ? value : null);
    } catch { return Promise.resolve(null); }
  }
  if (env.BOTMUX_PROTECTED_SECRET_FD !== '3') return Promise.resolve(null);
  return new Promise(resolve => {
    let socket, bytes = Buffer.alloc(0), done = false;
    const end = value => { if (done) return; done = true; clearTimeout(timer); bytes.fill(0); socket?.destroy(); resolve(value); };
    const timer = setTimeout(() => end(null), 5_000);
    try {
      socket = new Socket({ fd: 3, readable: true, writable: true });
      socket.on('error', () => end(null)); socket.on('end', () => end(null));
      socket.on('data', chunk => {
        if (done) return;
        if (bytes.length + chunk.length > 65_552) { end(null); return; }
        const old = bytes; bytes = Buffer.concat([bytes, chunk]); old.fill(0);
        const newline = bytes.indexOf(10);
        if (newline < 0) { if (bytes.length > 8) end(null); return; }
        const header = bytes.subarray(0, newline).toString('ascii');
        if (!/^[1-9][0-9]{0,4}$/.test(header) || Number(header) > 65_536) { end(null); return; }
        const length = newline + 1 + Number(header);
        if (bytes.length < length) return;
        if (bytes.length !== length) { end(null); return; }
        try { end(validatePrivateToolConfiguration(JSON.parse(bytes.subarray(newline + 1).toString('utf8')))); }
        catch { end(null); }
      });
      socket.write('KEY\n');
    } catch { end(null); }
  });
}

export function privateToolCaller(meta, sessionId, config) {
  const caller = meta?.botmuxTrustedCaller, principal = meta?.botmuxTrustedPrincipal;
  if (!config || !caller || caller.senderType !== 'user' || caller.source || caller.taskId
    || !id(caller.requestUserOpenId, 'ou_') || !id(caller.requestUserUnionId, 'on_')
    || !id(caller.requestLarkAppId, 'cli_') || !id(caller.turnId, 'om_')
    || !safeText(sessionId) || caller.sessionId !== sessionId || !config.allowedAppIds.includes(caller.requestLarkAppId)) return null;
  if (config.authSource === 'botmux-user') {
    if (!Array.isArray(caller.hostCapabilities) || !caller.hostCapabilities.includes('result_delivery_receipt_only_v1')) return null;
  } else if (!Array.isArray(meta?.botmuxGrantedCapabilities) || !meta.botmuxGrantedCapabilities.includes(PRIVATE_LARK_CAPABILITY)
    || principal?.type !== 'human' || !safeText(principal.verifiedEmail)
    || principal.openId !== caller.requestUserOpenId || principal.unionId !== caller.requestUserUnionId
    || principal.appId !== caller.requestLarkAppId || principal.turnId !== caller.turnId
    || principal.dispatchAttempt !== caller.dispatchAttempt) return null;
  return Object.freeze({ openId: caller.requestUserOpenId, unionId: caller.requestUserUnionId, appId: caller.requestLarkAppId, sessionId, turnId: caller.turnId });
}

// Existing central platform API and existing Lark CLI variables. The platform
// retains refresh credentials and enforces user/team/machine consent and scopes.
export async function requestPrivateLarkGrant(config, caller, deadlineMs, signal) {
  if (config.authSource === 'botmux-user') return requestBotmuxUserGrant(config, caller, deadlineMs, signal);
  const { unionId, appId, sessionId, turnId } = caller;
  const payload = Buffer.from(JSON.stringify({ unionId, appId, sessionId, turnId, tool: 'lark-cli', machineId: config.machineId, machineConsent: true }));
  const response = await new Promise((resolve, reject) => {
    const req = httpsRequest(new URL('/v1/machine/credential-grant', config.platformUrl), {
      method: 'POST', agent: false, signal,
      headers: { authorization: `Bearer ${config.machineToken}`, 'content-type': 'application/json', 'content-length': payload.length },
    }, res => {
      let size = 0; const chunks = [];
      res.on('data', chunk => { size += chunk.length; if (size > 65_536) req.destroy(failure('grant_invalid')); else chunks.push(chunk); });
      res.on('error', () => reject(failure('grant_unavailable')));
      res.on('end', () => { try { resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch { reject(failure('grant_invalid')); } });
    });
    const timer = setTimeout(() => req.destroy(failure('grant_unavailable')), Math.max(1, Math.min(30_000, deadlineMs - Date.now())));
    req.on('close', () => clearTimeout(timer)); req.on('error', () => reject(failure('grant_unavailable'))); req.end(payload);
  });
  if (response.status === 401 || response.status === 403) throw failure('user_authorization_required');
  if (response.status !== 200) throw failure('grant_unavailable');
  return validatePrivateLarkGrant(response.value, caller);
}

export function validatePrivateLarkGrant(value, caller, now = Date.now()) {
  const variables = value?.variables;
  if (value?.ok !== true || value.tool !== 'lark-cli' || value.unionId !== caller.unionId
    || !Number.isFinite(value.expiresAt) || value.expiresAt <= now || !variables || Array.isArray(variables)
    || Object.keys(variables).length !== 2 || !id(variables.LARKSUITE_CLI_APP_ID, 'cli_')
    || !safeText(variables.LARKSUITE_CLI_USER_ACCESS_TOKEN)) throw failure('grant_invalid');
  return { appId: variables.LARKSUITE_CLI_APP_ID, credential: variables.LARKSUITE_CLI_USER_ACCESS_TOKEN,
    expiresAt: Math.min(value.expiresAt, now + 24 * 60 * 60 * 1000) };
}

export function createPrivateToolBroker({ configuration, sessionId, pluginHome, mode,
  grant = requestPrivateLarkGrant, execute = executePrivateLarkTool } = {}) {
  const calls = new Map(); let latestTurn;
  const cancel = requestId => calls.get(JSON.stringify(requestId))?.controller.abort();
  async function run(request, handler) {
    const key = JSON.stringify(request.id);
    if (calls.has(key)) throw failure('call_conflict');
    const controller = new AbortController(), attempts = new Map();
    calls.set(key, { controller });
    try {
    const config = await configuration;
    if (controller.signal.aborted) throw failure('authority_revoked');
    const caller = privateToolCaller(request.params?._meta, sessionId, config);
    const observed = request.params?._meta?.botmuxTrustedCaller;
    if (observed?.sessionId === sessionId && observed.turnId) {
      const turn = JSON.stringify([observed.turnId, observed.dispatchAttempt]);
      if (latestTurn !== turn) { for (const [otherKey, entry] of calls) if (otherKey !== key) entry.controller.abort(); latestTurn = turn; }
    }
    if (!caller || mode() !== 'dual') return privateToolContext.run(undefined, handler);
    const check = () => { if (controller.signal.aborted) throw failure('authority_revoked'); };
    const invoke = async invocation => {
      let attempted = false, expiry = Infinity;
      try {
        check();
        if (!invocation || typeof invocation.callId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(invocation.callId)
          || !Number.isFinite(invocation.deadlineMs) || invocation.deadlineMs <= Date.now()) throw failure('invalid_request');
        const digest = createHash('sha256').update(JSON.stringify(invocation)).digest('hex');
        const prior = attempts.get(invocation.callId);
        if (prior) { if (prior.digest !== digest) throw failure('call_conflict'); return await prior.promise; }
        if (attempts.size >= 128) throw failure('call_limit');
        const promise = (async () => {
          const root = join(pluginHome, 'active-results-v1', 'tool-intents');
          mkdirSync(root, { recursive: true, mode: 0o700 });
          const stat = lstatSync(root);
          if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid()) throw failure('intent_unavailable');
          let marker = join(root, createHash('sha256').update(JSON.stringify([caller, invocation.callId])).digest('hex') + '.json');
          const diagnostic=createToolDiagnosticSink({root:join(pluginHome,'active-results-v1','tool-diagnostics'),caller,callId:invocation.callId,revision:invocation.resultRevision});
          let leaseCheck = () => {}, releaseLease = () => {};
          const leaseAuthority = () => { check(); leaseCheck(); if (Date.now() >= Math.min(expiry, invocation.deadlineMs)) throw failure('deadline'); };
          const guard = () => { leaseAuthority(); invocation.assertResultAuthority?.(); };
          const record = (status, diagnostic = {}) => {
            const safe = {};
            if (Number.isInteger(diagnostic.exitCode) && diagnostic.exitCode >= -127 && diagnostic.exitCode <= 255) safe.exitCode = diagnostic.exitCode;
            if (Number.isSafeInteger(diagnostic.providerCode) && diagnostic.providerCode >= 0) safe.providerCode = diagnostic.providerCode;
            if (['offline','read','write','high-risk-write','unknown'].includes(diagnostic.risk)) safe.risk = diagnostic.risk;
            const bytes = JSON.stringify({ version: 2, status, updatedAt: Date.now(), ...safe });
            if (status === 'running') {
              if (config.guardedCliFile && typeof invocation.createResourceScope === 'function' && safe.risk === 'write') {
                // Model call IDs are not replay authority for a scoped write.
                marker = join(root, createHash('sha256').update(JSON.stringify([caller, invocation.resultRevision,
                  invocation.args, invocation.files ?? []])).digest('hex') + '.json');
              }
              try { writeFileSync(marker, bytes, { flag: 'wx', mode: 0o600 }); attempted = true; }
              catch (error) { if (error.code === 'EEXIST') { attempted = true; throw failure('already_attempted'); } throw error; }
            }
            else { const temp = marker + '.' + randomUUID(); writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 }); renameSync(temp, marker); }
          };
          try { return await execute({ request: invocation, readOnly: invocation.readOnly === true, diagnostic,
            ...(typeof invocation.createResourceScope === 'function' && config.guardedCliFile ? {
              createResourceScope: options => invocation.createResourceScope({ ...options, caller, brand: config.brand, resourceIdentity: config.resourceIdentity ?? 'user' }),
              guardedCli: { privateHome: join(pluginHome, 'private'), file: config.guardedCliFile, sha256: config.guardedCliSha256 },
            } : {}),
            scratchRoot: join(pluginHome, 'active-results-v1', 'tool-scratch'), binding: { realBinary: config.cliBinary, appId: caller.appId, brand: config.brand, resourceIdentity: config.resourceIdentity ?? 'user' },
            assertAuthority: guard, assertResourceAuthority: leaseAuthority, record, credential: async () => {
              guard(); const identity = await grant({ ...config, privateHome: join(pluginHome, 'private') }, caller, invocation.deadlineMs, controller.signal);
              leaseCheck = identity.assertAuthority ?? (() => {}); releaseLease = identity.release ?? (() => {});
              expiry = identity.expiresAt; guard(); return identity;
            } }); } catch(error) {emitToolDiagnostic(diagnostic,toolFailureDiagnostic(error,'broker'));throw error;} finally { releaseLease(); }
        })().catch(error => ({ exitCode: 77, stdout: '', stderr: /^protected_tool_[a-z_]+$/.test(error?.message) ? error.message : 'protected_tool_execution_failed', effectsPossible: attempted }));
        attempts.set(invocation.callId, { digest, promise });
        return await promise;
      } catch (error) {
        return { exitCode: 77, stdout: '', stderr: /^protected_tool_[a-z_]+$/.test(error?.message) ? error.message : 'protected_tool_execution_failed', effectsPossible: attempted };
      }
    };
    // Expose a separate host-only capability. Generic callbacks without an
    // enforcing executor must never receive a pretend read-only authority.
    invoke.resourceActor = Object.freeze({ mode: config.resourceIdentity ?? 'user', appId: caller.appId, ownerOpenId: caller.openId, brand: config.brand ?? 'feishu' });
    invoke.readOnly = invocation => invoke({ ...invocation, readOnly: true });
    if (config.guardedCliFile) invoke.resourceScoped = invocation => invoke({ ...invocation, readOnly: true });
    return await privateToolContext.run(invoke, handler);
    }
    finally { controller.abort(); calls.delete(key); }
  }
  return { run, cancel };
}

const broker = createPrivateToolBroker({ configuration: readPrivateToolConfiguration(), sessionId: process.env.BOTMUX_SESSION_ID,
  pluginHome: process.env.BOTMUX_PLUGIN_HOME, mode: () => process.env.DATA_MCP_MODEL_MODE ?? 'single' });
export const runPrivateToolCall = (request, handler) => broker.run(request, handler);
export const cancelPrivateToolCall = requestId => broker.cancel(requestId);
export const privateToolForCurrentCall = () => privateToolContext.getStore();
