import { build } from 'esbuild';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Build only; installation and activation are separate maintenance actions.
const source = process.argv[2] && realpathSync(process.argv[2]);
if (!source || JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).name !== 'botmux'
  || realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: source, encoding: 'utf8' }).trim()) !== source) {
  throw new Error('maintainable_host_source_required');
}
const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(plugin, 'build', 'user-library'); mkdirSync(output, { recursive: true });
const entry = [
  "import {getBotClient} from './src/bot-registry.ts'; export async function tenant(appId) {return getBotClient(appId).tokenManager.getTenantAccessToken();} export {loadBotConfigs as load,registerBot as register} from './src/bot-registry.ts';",
  "export {resolveUserToken as token,resolveUserTokenWithScopes as scopedToken,userTokenAuthState as authState} from './src/utils/user-token.ts';",
  "export {resolveBoundLarkUserCredential as resolve} from './src/core/lark-tool-platform-credential.ts';",
  "export {larkUserNative as native} from './src/services/trigger-user-auth.ts';",
  "export {requestProtectedToolConfirmation as confirm} from './src/services/protected-tool-confirmation-client.ts';",
].join('\n');
const result = await build({ stdin: { contents: entry, resolveDir: source, sourcefile: 'protected-user-library-entry.ts' },
  bundle: true, treeShaking: true, platform: 'node', format: 'esm', target: 'node22', minify: true,
  // CJS dependencies still require Node built-ins at runtime. Bun supplies a
  // require global, but the Node ESM helper intentionally does not.
  banner: { js: 'import {createRequire as privateCreateRequire} from "node:module"; import {fileURLToPath as privateFilePath} from "node:url"; import {dirname as privateDirName} from "node:path"; const require=privateCreateRequire(import.meta.url); const __filename=privateFilePath(import.meta.url),__dirname=privateDirName(__filename);' },
  write: false, logLevel: 'silent', external: ['bun:sqlite'] });
const bytes = result.outputFiles[0].contents;
const sha256 = createHash('sha256').update(bytes).digest('hex');
const file = `botmux-user-library-${sha256}.mjs`;
try { writeFileSync(join(output, file), bytes, { mode: 0o400, flag: 'wx' }); }
catch (error) {
  if (error.code !== 'EEXIST' || createHash('sha256').update(readFileSync(join(output, file))).digest('hex') !== sha256) throw error;
}
writeFileSync(join(output, 'build-receipt.json'), JSON.stringify({ file, sha256,
  sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim(),
  // A source commit alone cannot identify a dirty candidate build.
  diffSha256: createHash('sha256').update(execFileSync('git', ['diff', '--binary', 'HEAD'], { cwd: source })).digest('hex'),
  confirmationSources: Object.fromEntries(['src/services/protected-tool-confirmation-client.ts', 'src/services/protected-tool-confirmation.ts', 'src/daemon.ts'].map(file => [file, createHash('sha256').update(readFileSync(join(source, file))).digest('hex')])),
}, null, 2) + '\n');
console.log(JSON.stringify({ file, sha256, installed: false }));
