"""Local, best-effort rejected-definition diagnostics. Never print these bytes."""
import fcntl
import json
import os
import re
import stat
import time
import uuid

MAX_DEFINITION_BYTES = 16 * 1024
MAX_TASK_BYTES = 64 * 1024
MAX_TASKS = 20
MAX_AGE = 7 * 24 * 60 * 60
TASK_FILE = re.compile(r'[a-f0-9-]{36}\.json')
DECODER = json.JSONDecoder(parse_int=str, parse_float=str)


def members(text):
    """Return raw JSON value slices, preserving numeric tokens and escapes."""
    if not isinstance(text, str) or not text.lstrip().startswith('{'):
        return {}
    position = text.index('{') + 1
    values = {}
    while True:
        while text[position].isspace(): position += 1
        if text[position] == '}': return values
        key, position = DECODER.raw_decode(text, position)
        while text[position].isspace(): position += 1
        if not isinstance(key, str) or text[position] != ':': raise ValueError()
        position += 1
        while text[position].isspace(): position += 1
        start = position
        _, position = DECODER.raw_decode(text, position)
        values[key] = text[start:position]
        while text[position].isspace(): position += 1
        if text[position] == '}': return values
        if text[position] != ',': raise ValueError()
        position += 1


def records(task_id, candidate_json, errors):
    root = members(candidate_json)
    groups = {kind: members(root.get(kind + 's')) for kind in ('fact', 'table', 'chart')}
    entries, seen, size = [], set(), 2
    for error in errors:
        kind, key = error.get('kind'), error.get('id')
        if error.get('code') != 'unsupported_or_invalid_definition' or kind not in groups:
            continue
        raw = groups[kind].get(key)
        if raw is None or (kind, key) in seen or len(raw.encode()) > MAX_DEFINITION_BYTES:
            continue
        seen.add((kind, key))
        entry = ('{"taskId":' + json.dumps(task_id) + ',"kind":' + json.dumps(kind)
                 + ',"definition":' + raw + '}')
        entry_size = len(entry.encode()) + (1 if entries else 0)
        if size + entry_size > MAX_TASK_BYTES: continue
        entries.append(entry)
        size += entry_size
    return ('[' + ','.join(entries) + ']').encode() if entries else None


def directory(path=None, parent=None, name=None, private=True):
    if parent is not None:
        try: os.mkdir(name, 0o700, dir_fd=parent)
        except FileExistsError: pass
    fd = os.open(path if parent is None else name,
                 os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    info = os.fstat(fd)
    if info.st_uid != os.getuid() or info.st_mode & (0o077 if private else 0o022):
        os.close(fd)
        raise PermissionError()
    return fd


def cleanup(folder, now, reserve=None):
    retained = []
    for name in os.listdir(folder):
        if not TASK_FILE.fullmatch(name) and not name.startswith('.tmp-'):
            continue
        info = os.stat(name, dir_fd=folder, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode):
            # Unlink the entry itself, never a symlink target or directory tree.
            if stat.S_ISLNK(info.st_mode): os.unlink(name, dir_fd=folder)
            continue
        if name.startswith('.tmp-') or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_mtime <= now - MAX_AGE:
            os.unlink(name, dir_fd=folder)
        else:
            retained.append((info.st_mtime_ns, name))
    # Reserve capacity before publishing a new file. A process killed just
    # after rename must not leave twenty-one committed task files behind.
    keep = MAX_TASKS
    if reserve is not None:
        retained = [item for item in retained if item[1] != reserve]
        keep -= 1
    for _, name in sorted(retained, reverse=True)[keep:]:
        os.unlink(name, dir_fd=folder)


def capture_rejected_definitions(plugin_home, task_id, candidate_json, errors, *, now=None):
    """Keep at most twenty task files; expiry/cleanup runs on every verification.

    A brief lock wait serializes writers/cleanup. Diagnostics never hold up a
    result on an unsafe path, busy lock, oversized definition or disk failure.
    """
    descriptors = []
    temporary = None
    folder = None
    try:
        if not isinstance(task_id, str) or not re.fullmatch(r'[a-f0-9-]{36}', task_id): return False
        now = time.time() if now is None else now
        base = directory(path=plugin_home, private=False); descriptors.append(base)
        cache = directory(parent=base, name='active-results-v1'); descriptors.append(cache)
        folder = directory(parent=cache, name='numeric-rejections'); descriptors.append(folder)
        lock = os.open('.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=folder)
        descriptors.append(lock)
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1:
            return False
        until = time.monotonic() + 0.05
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= until: return False
                time.sleep(0.002)
        payload = records(task_id, candidate_json, errors)
        cleanup(folder, now, reserve=task_id + '.json' if payload else None)
        if payload:
            temporary = '.tmp-' + str(uuid.uuid4())
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder)
            try:
                with os.fdopen(fd, 'wb') as output:
                    output.write(payload)
                    output.flush()
                    os.fsync(output.fileno())
                os.utime(temporary, (now, now), dir_fd=folder, follow_symlinks=False)
                os.replace(temporary, task_id + '.json', src_dir_fd=folder, dst_dir_fd=folder)
                temporary = None
            finally:
                if temporary is not None:
                    os.unlink(temporary, dir_fd=folder)
                    temporary = None
            cleanup(folder, now)
        return True
    except Exception:
        # No exception text, paths, candidate bytes or diagnostic fields escape
        # through stdout, the numeric audit, receipts or the delivered result.
        return False
    finally:
        if temporary is not None and folder is not None:
            try: os.unlink(temporary, dir_fd=folder)
            except OSError: pass
        for fd in reversed(descriptors):
            os.close(fd)


if __name__ == '__main__':
    # A separate bounded process: even fsync or a lock wait cannot hold up the
    # already-verified reply. No request/definition bytes go to either stream.
    import signal
    import sys
    def expired(*_): raise TimeoutError()
    try:
        signal.signal(signal.SIGALRM, expired)
        signal.setitimer(signal.ITIMER_REAL, 0.5)
        request = json.load(sys.stdin)
        capture_rejected_definitions(request.get('plugin_home'), request.get('task_id'),
                                     request.get('candidate_json'), request.get('errors', []))
    except Exception:
        pass
