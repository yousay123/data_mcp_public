"""Bounded, descriptor-relative snapshots of task result files, never host paths."""
import hashlib
import json
import os
import stat
import sys

MAX_FILE = 8 * 1024 * 1024
MAX_TOTAL = 16 * 1024 * 1024
# Code and arbitrary binaries are not calculation output. No path from a model
# declaration is accepted; the host supplies only pre-opened task directories.
TEXT = {'.json', '.jsonl', '.csv', '.tsv', '.txt', '.md', '.log', '.xml', '.yaml', '.yml'}


def scan(previous=None, written_paths=None, root=None):
    hashes, outputs = {}, []
    incomplete, total, entries = False, 0, 0

    # Exclude every directly written inode. Resolve from the pinned task root,
    # rejecting symlinks in any component; raw model paths never grant reads.
    excluded = set()
    try:
        if written_paths:
            if not isinstance(root, str) or not os.path.isabs(root) or len(written_paths) > 2048:
                raise ValueError()
            for path in written_paths:
                relative = os.path.relpath(os.path.normpath(path if os.path.isabs(path) else os.path.join(root, path)), root)
                parts = relative.split(os.sep)
                if not parts or any(part in ('', '.', '..') for part in parts):
                    raise ValueError()
                parent = os.dup(4)
                try:
                    for part in parts[:-1]:
                        child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
                        os.close(parent)
                        parent = child
                    item = os.open(parts[-1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
                    try:
                        info = os.fstat(item)
                        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
                            raise ValueError()
                        excluded.add((info.st_dev, info.st_ino))
                    finally:
                        os.close(item)
                finally:
                    os.close(parent)
    except (OSError, ValueError, TypeError):
        return {'hashes': {}, 'outputs': [], 'incomplete': True}

    def visit(fd, prefix, depth=0):
        nonlocal incomplete, total, entries
        if depth > 8:
            incomplete = True
            return
        for name in sorted(os.listdir(fd)):
            entries += 1
            if entries > 2048:
                incomplete = True
                return
            if name.startswith('.') or name == 'dm_analysis_usage.jsonl':
                continue
            try:
                s = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if stat.S_ISDIR(s.st_mode):
                    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    try:
                        visit(child, prefix + name + '/', depth + 1)
                    finally:
                        os.close(child)
                    continue
                if os.path.splitext(name)[1].lower() not in TEXT:
                    continue
                if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != os.getuid():
                    incomplete = True
                    continue
                if s.st_size > MAX_FILE or total + s.st_size > MAX_TOTAL:
                    incomplete = True
                    continue
                item = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    before = os.fstat(item)
                    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != os.getuid() or before.st_size > MAX_FILE:
                        raise ValueError()
                    data = b''
                    while len(data) <= before.st_size:
                        part = os.read(item, min(65536, before.st_size + 1 - len(data)))
                        if not part:
                            break
                        data += part
                    after = os.fstat(item)
                    attributes = lambda v: (v.st_dev, v.st_ino, v.st_size, v.st_mtime_ns, v.st_ctime_ns, v.st_nlink)
                    if attributes(before) != attributes(after) or len(data) != before.st_size or total + len(data) > MAX_TOTAL:
                        raise ValueError()
                    if (before.st_dev, before.st_ino) in excluded:
                        continue
                    text = data.decode('utf-8')
                    if '\x00' in text:
                        continue
                finally:
                    os.close(item)
                total += len(data)
                key = prefix + name
                hashes[key] = hashlib.sha256(data).hexdigest()
                if previous is not None and previous.get(key) != hashes[key]:
                    outputs.append(text)
            except (OSError, ValueError, UnicodeError):
                incomplete = True
    visit(3, 'tmp/')
    return {'hashes': hashes, 'outputs': outputs, 'incomplete': incomplete}


if __name__ == '__main__':
    try:
        request = json.load(sys.stdin)
        print(json.dumps(scan(request.get('previous'), request.get('written_paths'), request.get('root')), ensure_ascii=False))
    except (OSError, ValueError, TypeError):
        sys.exit(1)
