// CLI metadata parser derived from the existing managed lark-cli invocation parser.
// Kept inside the private plugin; execution still uses the installed Lark CLI.
export class PrivateLarkInvocationError extends Error {
  constructor(kind,message,parameterKey) {super(message);this.kind=kind;this.parameterKey=parameterKey;}
}
const argumentError=(message,parameterKey)=>new PrivateLarkInvocationError('argument',message,parameterKey);
function parseHelp(text) {
  const flags = /* @__PURE__ */ new Map();
  const commands = /* @__PURE__ */ new Set();
  let section = "";
  for (const line of text.split("\n")) {
    if (/^(Available Commands|Additional Commands|Lark domains|Agent tooling|CLI management):/.test(line)) section = "commands";
    else if (/^(Global Flags|Flags|Inherited Flags):/.test(line)) section = "flags";
    else if (/^\S/.test(line)) section = "";
    if (section !== "commands") {
      const match = /^\s+(?:(-[A-Za-z0-9]),\s+)?(--[A-Za-z0-9][A-Za-z0-9_-]*)(?: ([^\s].*?))?\s{2,}/.exec(line);
      if (!match) continue;
      const type = match[3];
      const takesValue = !!type && (!type.startsWith("[") || /^\[\s*(?:["'[{]|-?\d|true\b|false\b|null\b)/.test(type));
      const flag = { name: match[2], takesValue };
      flags.set(match[2], flag);
      if (match[1]) flags.set(match[1], flag);
    } else if (section === "commands") {
      const match = /^\s+([+\w][\w.+-]*)(?:\s|$)/.exec(line);
      if (match) commands.add(match[1]);
    }
  }
  const usage = /(?:^|\n)Usage:\s*\n\s+([^\n]+)/.exec(text)?.[1]?.trim();
  if (!usage || !flags.has("--help")) throw new PrivateLarkInvocationError("metadata","Cannot read lark-cli command metadata; command not executed");
  return { flags, commands, usage };
}
function parseLarkToolInvocation(args, binding, readHelp, onFlag) {
  const output = [], command = [], operands = [];
  let metadata = parseHelp(readHelp(command));
  const inheritedFlags = new Map([...metadata.flags].filter(([, flag]) => flag.name !== "--help" && flag.name !== "--version"));
  let mode = binding.defaultAs, sawAs = false, sawProfile = false;
  let showHelp = false, version = false, doctorOffline = false, literalIndex = -1;
  let passthroughProfile;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      literalIndex = output.length;
      output.push(...args.slice(i));
      break;
    }
    if (arg.startsWith("-") && arg !== "-") {
      const eq = arg.indexOf("=");
      const flagName = eq < 0 ? arg : arg.slice(0, eq);
      let flag = metadata.flags.get(flagName);
      let inlineValue = eq < 0 ? void 0 : arg.slice(eq + 1);
      if (!flag && /^-[^-].+/.test(arg)) {
        flag = metadata.flags.get(arg.slice(0, 2));
        if (!flag?.takesValue) throw argumentError(`Unsupported flag form ${arg}; use separate flags`);
        inlineValue = arg.slice(2);
      }
      if (!flag && flagName === "--as") flag = { name: "--as", takesValue: true };
      if (!flag) throw argumentError(`Unknown lark-cli flag ${flagName}; command not executed`);
      let value = inlineValue;
      if (flag.takesValue && value === void 0) {
        if (i + 1 >= args.length) throw argumentError(`${flagName} requires a value`,flag.name);
        value = args[++i];
      }
      onFlag?.(flag.name, value);
      if (flag.name === "--as") {
        if (sawAs || value !== "bot" && value !== "user") throw argumentError("Use exactly one --as bot or --as user",'--as');
        sawAs = true;
        mode = value;
        continue;
      }
      if (flag.name === "--profile") {
        if (sawProfile) throw argumentError("Use at most one --profile",'--profile');
        if (!value) throw argumentError("--profile requires a non-empty value",'--profile');
        sawProfile = true;
        if (value === binding.appId) {
          continue;
        }
        passthroughProfile = value;
        output.push(arg);
        if (flag.takesValue && inlineValue === void 0) output.push(value);
        continue;
      }
      if (flag.name === "--help") showHelp = value !== "false";
      if (flag.name === "--version") version = value !== "false";
      if (flag.name === "--offline") doctorOffline = value !== "false";
      output.push(arg);
      if (flag.takesValue && inlineValue === void 0) output.push(value);
      continue;
    }
    if (metadata.commands.size > 0) {
      const next = parseHelp(readHelp([...command, arg]));
      if (!metadata.commands.has(arg) && next.usage === metadata.usage) {
        throw argumentError(`Unknown lark-cli command ${arg}`);
      }
      next.flags = new Map([...inheritedFlags, ...next.flags]);
      command.push(arg);
      metadata = next;
    } else operands.push(arg);
    output.push(arg);
  }
  const root = command[0], sub = command[1];
  const offline = showHelp || version || !root || metadata.commands.size > 0 || root === "help" || root === "schema" || root === "skills" && ["read", "list"].includes(sub) || root === "event" && ["list", "schema"].includes(sub) || root === "doctor" && doctorOffline;
  const supportsAs = metadata.flags.has("--as");
  // --as is the private wrapper's identity selector. Some installed CLI
  // versions select the user solely from their credential environment and
  // expose no native --as flag; do not forward it to those versions.
  if (!offline && !passthroughProfile && ["auth", "profile", "config", "update"].includes(root) && !(root === "auth" && sub === "status")) {
    throw new PrivateLarkInvocationError('account_policy','Managed lark-cli cannot change accounts. For this application authorization use botmux auth request --scope "<required scopes>" --json');
  }
  const publicUsage=metadata.usage.replace(/^lark-cli(?:\.exe)?\s*/, '').split(/\s+(?=[<\[])/)[0].trim();
  const diagnosticContract={verified:publicUsage===command.join(' '),flagNames:[...new Set([...metadata.flags.values()].map(v=>v.name))]};
  return { args: output, command, operands, mode, sawAs, offline, supportsAs, showHelp, literalIndex, passthroughProfile,diagnosticContract };
}
function larkToolExecutionArgs(invocation) {
  const args = [...invocation.args];
  if (!invocation.offline) {
    if (!invocation.passthroughProfile && invocation.supportsAs) {
      args.splice(invocation.literalIndex < 0 ? args.length : invocation.literalIndex, 0, "--as", invocation.mode);
    } else if (invocation.passthroughProfile && invocation.sawAs && invocation.supportsAs) {
      args.splice(invocation.literalIndex < 0 ? args.length : invocation.literalIndex, 0, "--as", invocation.mode);
    }
  }
  return args;
}
export {
  larkToolExecutionArgs,
  parseLarkToolInvocation
};
