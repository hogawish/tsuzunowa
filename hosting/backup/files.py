"""Docker helper: independent generation trees, byte-verified reuse and manifests."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def walk_error(error):
    raise error


def inventory(root):
    if not root.is_dir() or root.is_symlink():
        raise ValueError(f'not a real directory: {root}')
    result = {}
    for base, dirs, files in os.walk(root, followlinks=False, onerror=walk_error):
        for name in dirs + files:
            path = Path(base) / name
            mode = path.lstat().st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise ValueError(f'unsupported file type: {path}')
            if stat.S_ISREG(mode):
                result[str(path.relative_to(root))] = digest(path)
            else:
                result[str(path.relative_to(root)) + '/'] = 'directory'
    return result


def snapshot(src, dst, previous):
    hashes = inventory(src)
    # A new tree excludes deleted files. Never overwrite a hardlink.
    for base, dirs, files in os.walk(src, onerror=walk_error):
        relative = Path(base).relative_to(src)
        (dst / relative).mkdir(parents=True, exist_ok=True, mode=0o700)
        for name in files:
            rel = relative / name
            target = dst / rel
            old = previous / rel
            if old.is_file() and not old.is_symlink() and digest(old) == hashes[str(rel)]:
                os.link(old, target)
            else:
                shutil.copyfile(src / rel, target)
                target.chmod(0o600)
            if digest(target) != hashes[str(rel)]:
                raise ValueError(f'copy verification failed: {rel}')
    if inventory(src) != hashes:
        raise ValueError('source changed while copying; keep all writers stopped')


def verify(root):
    expected = json.loads((root / 'COMPLETE').read_text())
    actual = inventory(root)
    actual.pop('COMPLETE')
    if not expected or actual != expected:
        raise ValueError('generation checksum mismatch')


if __name__ == '__main__':
    operation, *args = sys.argv[1:]
    paths = [Path(arg) for arg in args]
    if operation == 'snapshot':
        snapshot(*paths)
    elif operation == 'seal':
        root, = paths
        hashes = inventory(root)
        if not (root / 'database.pgc').stat().st_size:
            raise ValueError('empty database dump')
        (root / 'COMPLETE').write_text(json.dumps(hashes, sort_keys=True))
    elif operation == 'verify':
        verify(paths[0])
    elif operation == 'compare':
        if inventory(paths[0]) != inventory(paths[1]):
            raise ValueError('restored attachment file set/checksum mismatch')
    elif operation == 'retain':
        root = paths[0]
        current = (root / 'LAST_SUCCESS').read_text().strip()
        generations = sorted((p for p in (root / 'generations').iterdir()
                             if re.fullmatch(r'\d{8}T\d{6}Z-[a-zA-Z0-9]+', p.name)
                             and p.is_dir() and not p.is_symlink()
                             and (p / 'COMPLETE').is_file()),
                             key=lambda p: (p.name == current, p.stat().st_mtime_ns, p.name))
        for old in generations[:-int(args[1])]:
            if old.name != current:
                shutil.rmtree(old)
    else:
        raise ValueError('unknown operation')
