import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { assertPrivateDirectory } from './private-paths.js';

// Verify a pinned, host-installed executable using bounded memory. There is no
// model-selected path, executable discovery, symlink or unsigned fallback.
export function verifiedNativeGuard({ privateHome, file, sha256 }) {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,179}$/.test(file || '') || ['.', '..'].includes(file)
    || !/^[a-f0-9]{64}$/.test(sha256 || '')) throw new Error('protected_tool_guard_configuration');
  assertPrivateDirectory(privateHome);
  const path = join(privateHome, file), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.mode & 0o077 || !(before.mode & 0o100)
      || before.size < 1 || before.size > 512 * 1024 * 1024
      || process.getuid && before.uid !== process.getuid()) throw new Error('protected_tool_guard_integrity');
    const hash = createHash('sha256'), buffer = Buffer.alloc(256 * 1024); let count, total = 0;
    while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) { hash.update(buffer.subarray(0, count)); total += count; }
    const after = fstatSync(fd);
    if (total !== before.size || before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs || hash.digest('hex') !== sha256) throw new Error('protected_tool_guard_integrity');
    return path;
  } finally { closeSync(fd); }
}
