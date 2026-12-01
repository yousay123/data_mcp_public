import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function larkToolChildEnv(base, binding, identity) {
  return { ...base, LARKSUITE_CLI_CONFIG_DIR: binding.configDir,
    LARKSUITE_CLI_DATA_DIR: join(binding.configDir, 'data'),
    LARKSUITE_CLI_APP_ID: identity?.appId || binding.appId,
    LARKSUITE_CLI_BRAND: binding.brand,
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    ...(identity ? { [identity.mode === 'bot' ? 'LARKSUITE_CLI_TENANT_ACCESS_TOKEN' : 'LARKSUITE_CLI_USER_ACCESS_TOKEN']: identity.credential,
      LARKSUITE_CLI_DEFAULT_AS: identity.mode === 'bot' ? 'bot' : 'user', LARKSUITE_CLI_STRICT_MODE: identity.mode === 'bot' ? 'bot' : 'user' } : {}) };
}

// The private transport sees only the native CLI, system assets and this call's
// scratch files. No operator HOME, process filesystem or platform credential.
export function privateLarkLaunch(binary, args, root, platform = process.platform, controlFd = false) {
  const system = (platform === 'darwin'
    ? ['/System', '/usr/lib', '/usr/share', '/usr/bin', '/bin', '/dev', '/private/etc/ssl', '/private/etc/resolv.conf', '/private/etc/hosts']
    : ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ssl', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'])
    .filter(existsSync).map(path => ({ path, real: realpathSync(path) }));
  if (platform === 'darwin') {
    const q = JSON.stringify;
    const rules = ['(version 1)', '(deny default)', '(import "/System/Library/Sandbox/Profiles/bsd.sb")',
      '(allow process*)', '(allow signal)', '(allow mach*)', '(allow ipc*)', '(allow sysctl*)',
      '(allow file-ioctl)', '(allow iokit-open)', '(allow network*)', '(allow system-socket)',
      '(deny process-info* (target others))', '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
      '(allow file-read-metadata)',
      ...system.map(({ real }) => `(allow file-read* (subpath ${q(real)}))`),
      `(allow file-read* (literal ${q(binary)}) (subpath ${q(root)}))`,
      `(allow file-write* (subpath ${q(root)}) (literal "/dev/null"))`];
    const path = join(root, 'transport.sb');
    writeFileSync(path, rules.join('\n'), { mode: 0o600 });
    return { binary: '/usr/bin/sandbox-exec', args: ['-f', path, binary, ...args] };
  }
  if (platform !== 'linux') throw new Error('protected_tool_platform_unavailable');
  const bwrap = ['/usr/bin/bwrap', '/bin/bwrap'].find(existsSync);
  if (!bwrap) throw new Error('protected_tool_sandbox_unavailable');
  const flags = ['--die-with-parent', '--new-session', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--cap-drop', 'ALL'];
  if (controlFd) flags.push('--preserve-fds', '1');
  const parents = new Set();
  for (const path of [...system.flatMap(x => [x.path, x.real]), binary, root]) {
    for (let part = dirname(path); part !== '/'; part = dirname(part)) parents.add(part);
  }
  for (const path of [...parents].sort((a, b) => a.length - b.length)) flags.push('--dir', path);
  const mounted = new Set();
  for (const { real } of system) if (!mounted.has(real)) { flags.push('--ro-bind', real, real); mounted.add(real); }
  for (const { path, real } of system) if (path !== real) flags.push('--symlink', real, path);
  flags.push('--dev', '/dev', '--dir', '/proc', '--ro-bind', binary, binary, '--bind', root, root, '--chdir', root, '--', binary, ...args);
  return { binary: bwrap, args: flags };
}
