// A resource namespace proves ownership, not authorization for deletion.
export function destructiveLarkCommand(command) {
  return command.some(part => /(?:^|[+_-])(?:delete|remove|trash)(?:$|[-_])/i.test(part));
}

export function destructiveLarkShortcut(command, flags) {
  // Official CLI v1.0.69 base_ops.go: +base-create with nonempty --fields
  // replaces the initial table and issues DELETE internally. Reject the whole
  // compound shortcut before it creates anything, not only its last HTTP step.
  return command.join('/').toLowerCase() === 'base/+base-create'
    && typeof flags.get('--fields') === 'string' && flags.get('--fields').trim() !== '';
}

export function destructiveLarkRequest(method, pathname) {
  if (method?.toUpperCase() === 'DELETE') return true;
  let path = pathname;
  try {
    for (let i = 0; i < 4; i++) {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    }
  } catch { return false; } // The enclosing parser rejects malformed paths.
  return /\/batch_delete$/i.test(path.replace(/\/+$/, ''));
}
