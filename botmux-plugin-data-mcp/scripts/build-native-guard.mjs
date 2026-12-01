import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(plugin, 'native-lark-guard');
const [go, targetOS = process.platform === 'darwin' ? 'darwin' : 'linux', targetArch = process.arch === 'arm64' ? 'arm64' : 'amd64'] = process.argv.slice(2);
if (!go?.startsWith('/') || !['darwin', 'linux'].includes(targetOS) || !['arm64', 'amd64'].includes(targetArch)) throw new Error('explicit_go_toolchain_and_supported_target_required');
const output = join(plugin, 'build', 'native-guard', `${targetOS}-${targetArch}`);
mkdirSync(output, { recursive: true });
const file = `lark-guard-${targetOS}-${targetArch}`, path = join(output, file);
await new Promise((resolveBuild, reject) => {
  const child = spawn(go, ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-o', path, '.'], {
    cwd: source, env: { ...process.env, CGO_ENABLED: '0', GOOS: targetOS, GOARCH: targetArch }, stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.once('error', reject);
  child.once('exit', code => code === 0 ? resolveBuild() : reject(new Error('guard_build_failed')));
});
chmodSync(path, 0o500);
const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk);
const sha256 = hash.digest('hex');
const sourceHash = createHash('sha256');
function fingerprint(directory, relative = '') {
  for (const name of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (name.isDirectory()) fingerprint(join(directory, name.name), join(relative, name.name));
    else if (name.name.endsWith('.go') || ['go.mod', 'go.sum'].includes(name.name)) sourceHash.update(join(relative, name.name)).update('\0').update(readFileSync(join(directory, name.name)));
  }
}
fingerprint(source);
writeFileSync(join(output, 'build-receipt.json'), JSON.stringify({ file, sha256, targetOS, targetArch,
  sourceSha256: sourceHash.digest('hex'), upstream: 'github.com/larksuite/cli@v1.0.69',
  upstreamCommit: '4e44e51beff0a8081714de0fe8747a2b1b7c2b9e', installed: false }, null, 2) + '\n');
console.log(JSON.stringify({ path, sha256, installed: false }));
