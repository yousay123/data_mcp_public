import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const helper = fileURLToPath(new URL('../private-tools/user-credential.js', import.meta.url));
export function requestBotmuxUserGrant(config, caller, deadlineMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || Date.now() >= deadlineMs) { reject(new Error('protected_tool_authority_revoked')); return; }
    // Host libraries may log. stdout/stderr cannot become MCP protocol, model
    // input or a credential-bearing error. Only the private IPC carries a grant.
    const child = spawn(process.execPath, [helper], { env: {
      PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME,
      LANG: process.env.LANG || 'en_US.UTF-8', DATA_MCP_PRIVATE_AUTH_HELPER: '1',
      BOTS_CONFIG: config.registryPath,
    }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    let granted = false, current = true, timer;
    const operations = new Map();
    const clean = () => { clearTimeout(timer); signal?.removeEventListener('abort', release);
      for (const pending of operations.values()) { clearTimeout(pending.timer); pending.reject(new Error('protected_tool_authority_revoked')); }
      operations.clear(); };
    function release() { current = false; clean(); if (!granted) reject(new Error('protected_tool_authority_revoked')); child.kill('SIGKILL'); }
    const refused = code => { current = false; clean(); if (!granted) reject(new Error(code)); child.kill('SIGKILL'); };
    timer = setTimeout(() => refused('protected_tool_user_authorization_unavailable'), Math.max(1, Math.min(30_000, deadlineMs - Date.now())));
    signal?.addEventListener('abort', release, { once: true });
    child.on('error', () => refused('protected_tool_user_authorization_unavailable'));
    child.on('close', () => { current = false; clean(); if (!granted) reject(new Error('protected_tool_user_authorization_unavailable')); });
    child.on('message', message => {
      if (message?.type === 'operation_result') {
        const pending = operations.get(message.requestId);
        if (!pending) return;
        operations.delete(message.requestId); clearTimeout(pending.timer);
        if (message.ok !== true || typeof message.allowed !== 'boolean' || !current || signal?.aborted || Date.now() >= deadlineMs) pending.reject(new Error('protected_tool_confirmation_unavailable'));
        else pending.resolve(message.allowed);
        return;
      }
      if (message?.type === 'error') { refused(/^protected_tool_[a-z_]+$/.test(message.code) ? message.code : 'protected_tool_user_authorization_unavailable'); return; }
      if (message?.type === 'revoked') { current = false; clean(); return; }
      if (message?.type !== 'grant' || granted) return;
      if ((message.mode ?? 'user') !== (config.resourceIdentity ?? 'user') || message.mode === 'bot' && message.appId !== caller.appId || !/^cli_[A-Za-z0-9_-]{4,128}$/.test(message.appId) || typeof message.credential !== 'string'
        || !message.credential || /[\r\n\0]/u.test(message.credential) || !Number.isFinite(message.expiresAt)
        || message.expiresAt <= Date.now() || message.expiresAt > deadlineMs) { refused('protected_tool_grant_invalid'); return; }
      if (!current || signal?.aborted || Date.now() >= deadlineMs) { refused('protected_tool_authority_revoked'); return; }
      granted = true; clearTimeout(timer);
      const operation = request => new Promise((resolveOperation, rejectOperation) => {
        if (!current || signal?.aborted || Date.now() >= message.expiresAt || operations.size >= 16) {
          rejectOperation(new Error('protected_tool_authority_revoked')); return;
        }
        const requestId = randomUUID();
        const pending = { resolve: resolveOperation, reject: rejectOperation, timer: setTimeout(() => {
          operations.delete(requestId); rejectOperation(new Error('protected_tool_confirmation_unavailable'));
        }, Math.max(1, message.expiresAt - Date.now())) };
        operations.set(requestId, pending);
        child.send({ type: 'operation', requestId, request }, error => {
          if (!error) return;
          operations.delete(requestId); clearTimeout(pending.timer); rejectOperation(new Error('protected_tool_confirmation_unavailable'));
        });
      });
      resolve({ mode: message.mode ?? 'user', appId: message.appId, credential: message.credential, expiresAt: message.expiresAt, release,
        ...(message.operationAuthority === true ? {
          confirmOperation: request => operation({ ...request, action: 'confirm' }),
          assertLiveAuthority: async () => { if (await operation({ action: 'check' }) !== true) throw new Error('protected_tool_authority_revoked'); },
        } : {}),
        ...(Array.isArray(message.scopes) && message.scopes.length <= 1024 && message.scopes.every(s => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(s)) ? { scopes: message.scopes } : {}),
        assertAuthority() { if (!current || signal?.aborted || Date.now() >= message.expiresAt) throw new Error('protected_tool_authority_revoked'); } });
    });
    child.send({ type: 'grant', config, caller, deadlineMs }, error => { if (error) refused('protected_tool_user_authorization_unavailable'); });
  });
}
