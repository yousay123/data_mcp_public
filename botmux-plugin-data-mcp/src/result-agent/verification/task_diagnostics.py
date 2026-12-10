"""Private TEST-only diagnostic snapshots. Never emit paths or retained content."""
import fcntl
import json
import os
import re
import stat
import sys

TTL_MS = 24 * 60 * 60 * 1000
MAX_TASKS = 20
MAX_BYTES = 64 * 1024 * 1024
MAX_ENTRIES = 2048
ID = re.compile(r'[a-f0-9]{32}')


def remove(name, parent=3, expected=None):
    """Descriptor-relative deletion compatible with Python 3.9; never follow links."""
    if not isinstance(name, str) or name in ('', '.', '..') or '/' in name:
        raise ValueError()
    try: info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError: return
    if expected is not None and (info.st_dev, info.st_ino) != expected:
        raise OSError('directory_changed')
    if not stat.S_ISDIR(info.st_mode):
        os.unlink(name, dir_fd=parent)
        return
    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        opened = os.fstat(child)
        identity = lambda s: (s.st_dev, s.st_ino)
        if identity(info) != identity(opened): raise OSError('directory_changed')
        for entry in os.listdir(child): remove(entry, child)
        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISDIR(current.st_mode) or identity(current) != identity(opened):
            raise OSError('directory_changed')
        os.rmdir(name, dir_fd=parent)
    finally: os.close(child)


def prune(now, reserve=0, keep=None, parent=3):
    entries = []
    for name in os.listdir(parent):
        if name == keep: continue
        if name.startswith('.pending-'):
            remove(name, parent)  # Lock owns all writers; recover interrupted copies.
        elif ID.fullmatch(name):
            try: info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError: continue
            expected = (info.st_dev, info.st_ino)
            try:
                fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
                try:
                    opened = os.fstat(fd)
                    if (opened.st_dev, opened.st_ino) != expected: raise OSError('directory_changed')
                    meta = os.open('meta.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                    try:
                        metadata = json.loads(os.read(meta, 4096))
                        created, ordinal = metadata['createdAt'], metadata['ordinal']
                    finally: os.close(meta)
                finally: os.close(fd)
            except (OSError, ValueError, KeyError, TypeError):
                remove(name, parent, expected)
                continue
            # Deletion errors must not be retried against a replacement inode.
            if type(created) is not int or type(ordinal) is not int or ordinal < 1 or now - created >= TTL_MS:
                remove(name, parent, expected)
            else: entries.append((ordinal, created, name, expected))
    entries.sort()
    while len(entries) > MAX_TASKS - reserve:
        _, _, name, expected = entries.pop(0)
        remove(name, parent, expected)
    return max((entry[0] for entry in entries), default=0)


def write_json(fd, name, value):
    out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    try:
        with os.fdopen(out, 'w', encoding='utf8', closefd=False) as handle:
            json.dump(value, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(out)
    finally: os.close(out)


def write_draft(fd, value):
    if not isinstance(value, str): return
    data = value.encode('utf8')
    if len(data) > 200000: raise ValueError()
    out = os.open('draft.md', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    try:
        with os.fdopen(out, 'wb', closefd=False) as handle:
            handle.write(data)
            handle.flush()
            os.fsync(out)
    finally: os.close(out)


def run(request):
    info = os.fstat(3)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        return None
    lock = os.open('.lock', os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=3)
    try:
        locked = os.fstat(lock)
        if not stat.S_ISREG(locked.st_mode) or locked.st_nlink != 1 or locked.st_uid != os.getuid() or locked.st_mode & 0o077:
            return None
        fcntl.flock(lock, fcntl.LOCK_EX)
        now = request['now']
        if type(now) is not int: return None
        ordinal = prune(now) + 1
        if request.get('op') != 'capture': return None
        name = request['id']
        if not isinstance(name, str) or not ID.fullmatch(name): return None
        pending = '.pending-' + name
        os.mkdir(pending, 0o700, dir_fd=3)
        target = os.open(pending, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=3)
        partial, total, count = False, 0, 0
        def copy(source, dest, depth=0):
            nonlocal partial, total, count
            if depth > 8:
                partial = True
                return
            for child in sorted(os.listdir(source)):
                count += 1
                if count > MAX_ENTRIES:
                    partial = True
                    return
                try:
                    info = os.stat(child, dir_fd=source, follow_symlinks=False)
                    if info.st_uid != os.getuid():
                        partial = True
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        src = os.open(child, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=source)
                        try:
                            os.mkdir(child, 0o700, dir_fd=dest)
                            dst = os.open(child, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dest)
                            try: copy(src, dst, depth + 1)
                            finally: os.close(dst)
                        finally: os.close(src)
                    elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and total + info.st_size <= MAX_BYTES:
                        src = os.open(child, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source)
                        try:
                            before = os.fstat(src)
                            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != os.getuid() or total + before.st_size > MAX_BYTES: raise ValueError()
                            data = bytearray()
                            while len(data) <= before.st_size:
                                chunk = os.read(src, min(65536, before.st_size + 1 - len(data)))
                                if not chunk: break
                                data.extend(chunk)
                            after = os.fstat(src)
                            identity = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_nlink)
                            if identity(before) != identity(after) or len(data) != before.st_size or total + len(data) > MAX_BYTES: raise ValueError()
                            out = os.open(child, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dest)
                            try:
                                with os.fdopen(out, 'wb', closefd=False) as handle:
                                    handle.write(data)
                                    handle.flush()
                            finally: os.close(out)
                            total += len(data)
                        finally: os.close(src)
                    else: partial = True
                except (OSError, ValueError): partial = True
        try:
            os.mkdir('tmp', 0o700, dir_fd=target)
            tmp = os.open('tmp', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=target)
            try: copy(4, tmp)
            finally: os.close(tmp)
            write_json(target, 'commands.json', request.get('commands', []))
            write_draft(target, request.get('draft'))
            write_json(target, 'meta.json', {'createdAt': now, 'ordinal': ordinal, 'partial': partial or request.get('partial') is True})
            os.fsync(target)
        finally: os.close(target)
        # Reserve before atomic publication: a crash cannot commit task 21.
        prune(now, reserve=1, keep=pending)
        os.rename(pending, name, src_dir_fd=3, dst_dir_fd=3)
        os.fsync(3)
        return name
    finally: os.close(lock)


if __name__ == '__main__':
    try:
        print(json.dumps({'id': run(json.load(sys.stdin))}))
    except (OSError, ValueError, KeyError, TypeError, OverflowError):
        print('{}')  # Diagnostics never reject a result or expose exception text.
