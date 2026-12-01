import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, lstatSync, readdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { larkToolChildEnv, privateLarkLaunch } from "./private-lark-sandbox.js";
import { larkToolExecutionArgs, parseLarkToolInvocation } from "./private-lark-invocation.js";
import { PRIVATE_LARK_GUARDIAN } from './private-lark-guardian.js';
import { createHash, randomBytes } from 'node:crypto';
import { createNativeLarkControl } from './native-lark-control.js';
import { verifiedNativeGuard } from './verified-native-guard.js';
import { destructiveLarkCommand, destructiveLarkRequest, destructiveLarkShortcut } from './lark-destructive-policy.js';
import {emitToolDiagnostic,toolFailureDiagnostic,cliFailureDiagnostic} from './private-tool-diagnostic.js';
import {invocationDiagnosticContext} from './lark-diagnostic-fields.js';
const MAX_BYTES = 8 * 1024 * 1024;
const activeScratch = new Set();
function jqCode(program) {
  let pos = 0;
  const expression = (nested = false, depth = 0) => {
    if (depth > 64) throw new Error("protected_tool_invalid_request");
    let out = "";
    while (pos < program.length) {
      const ch = program[pos++];
      if (ch === "#") {
        while (pos < program.length && program[pos] !== "\n") pos++;
        continue;
      }
      if (ch === '"') {
        while (pos < program.length) {
          const text = program[pos++];
          if (text === '"') break;
          if (text === "\\") {
            const escaped = program[pos++];
            if (escaped === "(") out += ` (${expression(true, depth + 1)}) `;
          }
        }
        continue;
      }
      if (ch === "(") out += ` (${expression(true, depth + 1)}) `;
      else if (ch === ")" && nested) return out;
      else out += ch;
    }
    return out;
  };
  return expression();
}
function protectedLarkExecutable(binary) {
  const real = realpathSync(binary);
  if (basename(real) === "run.js" && basename(dirname(real)) === "scripts") {
    const root = dirname(dirname(real));
    try {
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      if (pkg.name === "@larksuite/cli") return realpathSync(join(root, "bin", process.platform === "win32" ? "lark-cli.exe" : "lark-cli"));
    } catch {
      throw new Error("protected_tool_installation_unavailable");
    }
    throw new Error("protected_tool_installation_unavailable");
  }
  return real;
}
async function executePrivateLarkTool(input) {
  let stage='preflight';
  try {
  const { request, binding } = input;
  input.assertAuthority();
  if (!Array.isArray(request.args) || !request.args.length || request.args.length > 256 || request.args.some((a) => typeof a !== "string" || a.includes("\0")) || Buffer.byteLength(JSON.stringify(request)) > MAX_BYTES || !Number.isFinite(request.deadlineMs) || request.deadlineMs <= Date.now()) throw new Error("protected_tool_invalid_request");
  if (typeof input.scratchRoot !== 'string' || !input.scratchRoot.startsWith('/')) throw new Error('protected_tool_scratch_required');
  mkdirSync(input.scratchRoot, { recursive: true, mode: 0o700 });
  const scratch = lstatSync(input.scratchRoot);
  if (!scratch.isDirectory() || scratch.isSymbolicLink() || scratch.mode & 0o077
    || process.getuid && scratch.uid !== process.getuid()) throw new Error('protected_tool_scratch_invalid');
  const scratchRoot = realpathSync(input.scratchRoot);
  // Crash leftovers stay under the existing protected result boundary. Their
  // lifetime exceeds the maximum transport deadline, never an active call.
  for (const name of readdirSync(scratchRoot).slice(0, 256)) {
    if (!/^call-[A-Za-z0-9]+$/.test(name)) continue;
    const path = join(scratchRoot, name);
    if (activeScratch.has(path)) continue;
    try { const stat = lstatSync(path); if (stat.isDirectory() && !stat.isSymbolicLink() && Date.now() - stat.mtimeMs > 15 * 60_000) rmSync(path, { recursive: true }); } catch {}
  }
  const root = realpathSync(mkdtempSync(join(scratchRoot, 'call-')));
  activeScratch.add(root);
  let resourceControl;
  try {
    const isolated = { ...binding, realBinary: protectedLarkExecutable(binding.realBinary), configDir: join(root, "config") };
    mkdirSync(isolated.configDir, { mode: 448 });
    const args = [...request.args], seen = /* @__PURE__ */ new Set();
    if (request.files !== void 0 && (!Array.isArray(request.files) || request.files.length > 6)) throw new Error("protected_tool_invalid_files");
    for (const file of request.files ?? []) {
      if (!file || !Number.isSafeInteger(file.index) || file.index < 0 || file.index >= args.length || seen.has(file.index) || args[file.index] !== `__botmux_file_${file.index}__` || typeof file.name !== "string" || !file.name || file.name.length > 180 || /[\\/\x00-\x1f]/.test(file.name) || [".", ".."].includes(file.name) || typeof file.data !== "string" || file.prefix !== void 0 && file.prefix !== "@") throw new Error("protected_tool_invalid_files");
      const bytes = Buffer.from(file.data, "base64");
      if (bytes.toString("base64") !== file.data) throw new Error("protected_tool_invalid_files");
      const path = join(root, `${file.index}-${file.name}`);
      writeFileSync(path, bytes, { mode: 384, flag: "wx" });
      args[file.index] = (file.prefix ?? "") + path;
      seen.add(file.index);
    }
    const cleanEnv = {
      HOME: root,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8"
    };
    const helpEnv = larkToolChildEnv(cleanEnv, isolated);
    const resourceIdentity = binding.resourceIdentity ?? 'user';
    let risk, dryRun = false, outputFiltered = false;
    const flags = new Map();
    const invocation = parseLarkToolInvocation(args, { ...isolated, defaultAs: resourceIdentity }, (command) => {
      const help = input.readHelp ? input.readHelp(command) : execFileSync(isolated.realBinary, [...command, "--help"], {
        env: helpEnv,
        cwd: root,
        encoding: "utf8",
        timeout: Math.min(5e3, Math.max(1, request.deadlineMs - Date.now())),
        maxBuffer: MAX_BYTES,
        stdio: ["ignore", "pipe", "ignore"]
      });
      risk = /^Risk:\s*(read|write|high-risk-write)\b/m.exec(help)?.[1];
      return help;
    }, (name, value) => {
      flags.set(name, value);
      if (name === "--dry-run") dryRun = value !== "false";
      if (name === '--jq') outputFiltered = true;
      if (name === '--format' && value !== 'json') outputFiltered = true;
      if (name === "--jq" && value !== void 0 && /\$ENV\b|(?:^|[^\w.$])(?:env(?!\s*:)|include|import|module)\b/.test(jqCode(value))) throw new Error("protected_tool_credential_operation_denied");
    });
    if (invocation.mode !== resourceIdentity || invocation.passthroughProfile) throw new Error("protected_tool_user_identity_required");
    const diagnosticContext=invocationDiagnosticContext(invocation);
    // The CLI's raw `api` help labels every HTTP method as write. Preserve
    // HTTP read semantics so a rejected GET is not reported as a lost write.
    if (invocation.command[0] === 'api') risk = ['GET', 'HEAD'].includes(invocation.operands[0]) ? 'read' : 'write';
    if (!invocation.offline && (destructiveLarkCommand(invocation.command)
      || !dryRun && destructiveLarkShortcut(invocation.command, flags))) {
      throw new Error('protected_tool_destructive_operation_denied');
    }
    if (!invocation.offline && ["auth", "application"].includes(invocation.command[0])) throw new Error("protected_tool_credential_operation_denied");
    if (!invocation.offline && invocation.command[0] === "api") {
      let path;
      try {
        path = invocation.operands[1];
        for (let i = 0; i < 4; i++) {
          const decoded = decodeURIComponent(path);
          if (decoded === path) break;
          path = decoded;
        }
        if (!path.startsWith("/open-apis/")) throw new Error();
        path = new URL(path, "https://open.feishu.cn").pathname;
      } catch {
        throw new Error("protected_tool_invalid_request");
      }
      if (!invocation.offline && destructiveLarkRequest(invocation.operands[0], path)) throw new Error('protected_tool_destructive_operation_denied');
      const userInfo = invocation.operands[0] === 'GET' && path === '/open-apis/authen/v1/user_info';
      if (!path.startsWith("/open-apis/") || !userInfo && /\/open-apis\/(?:auth|authen|application)(?:\/|$)/i.test(path)) throw new Error("protected_tool_credential_operation_denied");
    }
    // Read-only authority comes from the enclosing host policy. A model's
    // command, --dry-run or output filter cannot widen this restriction.
    // Classify before obtaining credentials or recording/dispatching a call.
    const resourceScoped = input.readOnly === true && !invocation.offline && (risk === 'write' || resourceIdentity === 'bot' && risk === 'high-risk-write')
      && invocation.literalIndex < 0 && typeof input.createResourceScope === 'function' && !!input.guardedCli;
    if (input.readOnly === true && !invocation.offline && (risk !== 'read' || invocation.literalIndex >= 0) && !resourceScoped) {
      throw new Error('protected_tool_read_only_required');
    }
    input.assertAuthority();
    if (Date.now() >= request.deadlineMs) throw new Error("protected_tool_deadline");
    stage='credential';
    const identity = invocation.offline ? void 0 : await input.credential();
    stage='preflight';
    input.assertAuthority();
    const env = larkToolChildEnv(cleanEnv, isolated, identity ? { ...identity, mode: resourceIdentity } : void 0);
    let executable = isolated.realBinary;
    if (resourceScoped) {
      if (!identity || resourceIdentity === 'user' && (!Array.isArray(identity.scopes) || !identity.scopes.length)
        || typeof identity.confirmOperation !== 'function' || typeof identity.assertLiveAuthority !== 'function') {
        throw new Error('protected_tool_resource_authority_required');
      }
      executable = verifiedNativeGuard(input.guardedCli);
      const nonce = randomBytes(32).toString('hex');
      const scope = input.createResourceScope({ channelId: createHash('sha256').update(nonce).digest('hex'),
        assertAuthority: input.assertResourceAuthority ?? input.assertAuthority,
        assertLive: identity.assertLiveAuthority, approve: identity.confirmOperation });
      scope.recoverStoredAcknowledgement();
      resourceControl = createNativeLarkControl({ nonce, scope, check: input.assertResourceAuthority ?? input.assertAuthority,
        deadlineMs: Math.min(request.deadlineMs, identity.expiresAt),diagnostic:input.diagnostic });
      Object.assign(env, { DATA_MCP_TOOL_CONTROL_FD: '3', DATA_MCP_TOOL_CONTROL_NONCE: nonce,
        DATA_MCP_TOOL_CONTROL_DEADLINE: String(Math.min(request.deadlineMs, identity.expiresAt)),
        DATA_MCP_TOOL_IDENTITY: resourceIdentity, DATA_MCP_TOOL_SCOPE_SNAPSHOT: JSON.stringify(identity.scopes ?? []) });
    }
    const timeout = Math.min(12e4, request.deadlineMs - Date.now());
    if (timeout <= 0) throw new Error("protected_tool_deadline");
    const effectRisk = invocation.offline ? 'offline' : risk ?? 'unknown';
    input.record?.("running", { risk: effectRisk });
    try {
      stage='transport';
      const result = await (input.run ?? runIsolated)(executable, larkToolExecutionArgs(invocation), env, root, input.assertAuthority, timeout, resourceControl);
      stage='authority';
      input.assertAuthority();
      if (Date.now() >= request.deadlineMs) throw new Error("protected_tool_outcome_unknown");
      let providerCode;
      if (!outputFiltered) try { const value = JSON.parse(result.stdout); if (Number.isSafeInteger(value?.code) && value.code >= 0) providerCode = value.code; } catch {}
      if (result.exitCode !== 0) emitToolDiagnostic(input.diagnostic,cliFailureDiagnostic(result,outputFiltered,diagnosticContext));
      input.record?.("completed", { risk: effectRisk, exitCode: result.exitCode, providerCode });
      return { ...result, effectsPossible: resourceControl ? resourceControl.effectsPossible() : !invocation.offline && !dryRun && risk !== "read" };
    } catch (error) {
      try {
        input.record?.("unknown", { risk: effectRisk });
      } catch {
      }
      throw error;
    }
  } finally {
    resourceControl?.close();
    activeScratch.delete(root);
    rmSync(root, { recursive: true, force: true });
  }
  } catch(error) {emitToolDiagnostic(input.diagnostic,toolFailureDiagnostic(error,stage));throw error;}
}
export async function runIsolated(binary, args, env, cwd, guard, timeout, resourceControl) {
  const launch = privateLarkLaunch(binary, args, cwd, process.platform, !!resourceControl);
  guard();
  return new Promise((resolve, reject) => {
    const guarded = process.platform === 'darwin';
    const child = guarded
      ? spawn(process.execPath, ['--eval', PRIVATE_LARK_GUARDIAN, String(process.pid), String(Date.now() + timeout)], { env, cwd, stdio: ['pipe', 'pipe', 'pipe', ...(resourceControl ? ['pipe'] : [])] })
      : spawn(launch.binary, launch.args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe', ...(resourceControl ? ['pipe'] : [])] });
    if (resourceControl) resourceControl.attach(child.stdio[3]);
    if (guarded) { child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify({ ...launch, controlFd: !!resourceControl })); }
    let stdout = "", stderr = "", bytes = 0, failure;
    const stop = (error) => {
      failure ??= error;
      child.kill(guarded ? 'SIGTERM' : 'SIGKILL');
    };
    const timer = setTimeout(() => stop(new Error("protected_tool_outcome_unknown")), timeout);
    const authority = setInterval(() => {
      try {
        guard();
      } catch {
        stop(new Error("protected_tool_authority_revoked"));
      }
    }, 100);
    for (const [stream, output] of [[child.stdout, "stdout"], [child.stderr, "stderr"]]) {
      stream.setEncoding("utf8");
      stream.on("data", (text) => {
        bytes += Buffer.byteLength(text);
        if (bytes > MAX_BYTES) {
          stop(new Error("protected_tool_output_limit"));
          return;
        }
        if (output === "stdout") stdout += text;
        else stderr += text;
      });
    }
    const clear = () => {
      clearTimeout(timer);
      clearInterval(authority);
      resourceControl?.close();
    };
    child.once("error", () => {
      clear();
      reject(new Error("protected_tool_spawn_failed"));
    });
    child.once("close", (code) => {
      clear();
      if (failure) reject(failure);
      else resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}
export {
  executePrivateLarkTool,
  protectedLarkExecutable
};
