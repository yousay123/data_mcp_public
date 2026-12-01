// Deployment-only: freeze existing public host authorization code into a private
// immutable artifact. No host configuration or credential is read by this build.
import { build } from 'esbuild';
import { builtinModules } from 'node:module';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { assertPrivateDirectory, readPrivateFile } from '../src/mcp/private-paths.js';
const options = {};
for (let i = 2; i < process.argv.length; i += 2) { if (!process.argv[i]?.startsWith('--') || !process.argv[i + 1]) throw new Error('deployment_argument_required'); options[process.argv[i].slice(2)] = process.argv[i + 1]; }
const source = options['module-root'], target = options['private-dir'];
for (const key of ['module-root', 'private-dir', 'registry', 'cli-binary']) if (!isAbsolute(options[key] || '')) throw new Error('deployment_absolute_path_required');
if (!/^cli_[A-Za-z0-9_-]{4,128}$/.test(options['app-id'] || '')) throw new Error('deployment_app_required');
const sources = ['bot-registry.js', 'utils/user-token.js', 'core/lark-tool-platform-credential.js', 'services/trigger-user-auth.js'];
for (const relative of sources) {
 const path = join(source, relative);
 for (const check of new Set([source, dirname(path), path])) {
  const stat = lstatSync(check);
  if (stat.isSymbolicLink() || stat.mode & 0o022 || process.getuid && ![0, process.getuid()].includes(stat.uid)) throw new Error('deployment_untrusted_source');
 }
}
mkdirSync(target, { recursive: true, mode: 0o700 }); assertPrivateDirectory(target);
const contents = `export {loadBotConfigsCached as load,registerBot as register} from ${JSON.stringify(join(source,sources[0]))};
export {resolveUserToken as token,resolveUserTokenWithScopes as scopedToken,userTokenAuthState as authState} from ${JSON.stringify(join(source,sources[1]))};
export {resolveBoundLarkUserCredential as resolve} from ${JSON.stringify(join(source,sources[2]))};
export {larkUserNative as native} from ${JSON.stringify(join(source,sources[3]))};`;
const result = await build({ stdin: { contents, resolveDir: source, sourcefile: 'private-host-user-library.js' },
 bundle: true, platform: 'node', format: 'esm', target: 'node22', minify: true, write: false, metafile: true,
 external: ['bun:*'], logLevel: 'silent',
 banner: { js: 'import {createRequire as privateCreateRequire} from "node:module"; import {fileURLToPath as privateFilePath} from "node:url"; import {dirname as privateDirName} from "node:path"; const require=privateCreateRequire(import.meta.url); const __filename=privateFilePath(import.meta.url),__dirname=privateDirName(__filename);' },
 plugins: [{ name: 'optional-websocket-native-fallback', setup(builder) {
  builder.onResolve({ filter: /^(bufferutil|utf-8-validate)$/ }, args => ({ path: args.path, namespace: 'optional-native-unavailable' }));
  builder.onLoad({ filter: /.*/, namespace: 'optional-native-unavailable' }, () => ({ contents: 'throw new Error("optional_native_acceleration_unavailable");', loader: 'js' }));
 } }],
});
const builtins = new Set(builtinModules);
for (const output of Object.values(result.metafile.outputs)) for (const item of output.imports) {
 if (item.external && !item.path.startsWith('node:') && !item.path.startsWith('bun:') && !builtins.has(item.path)) throw new Error('deployment_unbundled_dependency');
}
const bytes = result.outputFiles[0].contents;
if (bytes.length > 16 * 1024 * 1024) throw new Error('deployment_library_too_large');
const sha = createHash('sha256').update(bytes).digest('hex'), file = `botmux-user-library-${sha}.mjs`;
try { writeFileSync(join(target, file), bytes, { mode: 0o400, flag: 'wx' }); }
catch (error) { if (error.code !== 'EEXIST') throw error; if (createHash('sha256').update(readPrivateFile(target, file, 16*1024*1024)).digest('hex') !== sha) throw new Error('deployment_library_conflict'); }
console.log(JSON.stringify({ version: 1, authSource: 'botmux-user', libraryFile: file, librarySha256: sha,
 registryPath: options.registry, cliBinary: options['cli-binary'], allowedAppIds: [options['app-id']], brand: options.brand || 'feishu' }));
