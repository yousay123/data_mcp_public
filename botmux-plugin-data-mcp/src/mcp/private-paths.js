import { lstatSync, openSync, closeSync, fstatSync, readFileSync, constants } from 'node:fs';
import { dirname, join } from 'node:path';

export function assertPrivateDirectory(path) {
  for (const [dir, privateMode] of [[dirname(path), false], [path, true]]) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & (privateMode ? 0o077 : 0o022)
      || process.getuid && stat.uid !== process.getuid()) throw new Error('protected_tool_configuration_invalid');
  }
}

export function readPrivateFile(home, name, maxBytes) {
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || ['.', '..'].includes(name)) throw new Error('protected_tool_configuration_invalid');
  assertPrivateDirectory(home);
  const fd = openSync(join(home, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.mode & 0o077 || before.nlink !== 1 || before.size < 1 || before.size > maxBytes
      || process.getuid && before.uid !== process.getuid()) throw new Error('protected_tool_configuration_invalid');
    const bytes = readFileSync(fd), after = fstatSync(fd);
    if (bytes.length !== before.size || before.size !== after.size || before.dev !== after.dev || before.ino !== after.ino
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('protected_tool_configuration_invalid');
    return bytes;
  } finally { closeSync(fd); }
}
