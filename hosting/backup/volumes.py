"""Docker helper of daily.py: the only part that touches attachment volumes.

Volumes are mounted at /volumes/NAME and the work folder at /work. It answers one
JSON request per line, so that it is already running when the server is paused.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tarfile

VOLUMES, WORK = Path('/volumes'), Path('/work')
MB = 1024 * 1024


class HashingReader:
    """Feeds tarfile exactly `size` bytes and remembers their checksum."""

    def __init__(self, stream, size):
        self.stream, self.left = stream, size
        self.sha = hashlib.sha256()
        self.short = False

    def read(self, count):
        count = min(count, self.left)
        data = self.stream.read(count)
        if len(data) < count:
            # The file shrank. Fill up, so the archive stays readable.
            self.short = True
            data += bytes(count - len(data))
        self.left -= count
        self.sha.update(data)
        return data


class HashingWriter:
    def __init__(self, stream):
        self.stream = stream
        self.md5 = hashlib.md5()

    def write(self, data):
        self.md5.update(data)
        return self.stream.write(data)


def save(name, value):
    (WORK / name).write_text(json.dumps(value))
    if os.getuid() == 0:
        # A restore needs root in here. The host side need not be root.
        os.chown(WORK / name, WORK.stat().st_uid, WORK.stat().st_gid)


def load(name):
    return json.loads((WORK / name).read_text())


def look():
    """Every file as [volume, path, size, mtime_ns, uid, gid, mode], unopened."""
    rows, odd = [], 0
    for base in sorted(VOLUMES.iterdir()):
        pending = ['']
        while pending:
            relative = pending.pop()
            try:
                entries = list(os.scandir(base / relative))
            except FileNotFoundError:
                if relative:
                    continue
                raise
            for entry in entries:
                path = f'{relative}/{entry.name}' if relative else entry.name
                try:
                    info = entry.stat(follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    pending.append(path)
                elif stat.S_ISREG(info.st_mode):
                    rows.append([base.name, path, info.st_size, info.st_mtime_ns,
                                 info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)])
                else:
                    odd += 1
    return rows, odd


known = set()


def scan(request):
    rows, odd = look()
    save(request['to'], rows)
    return {'odd': odd}


def remember(request):
    known.clear()
    known.update(tuple(row) for row in load(request['from']))
    return {}


def freeze(request):
    """While the server is paused: list everything, copy what is not sent yet."""
    rows, odd = look()
    copies = []
    (WORK / 'frozen').mkdir()
    for row in rows:
        if tuple(row[:4]) not in known:
            name = f'frozen/{len(copies)}'
            shutil.copy2(VOLUMES / row[0] / row[1], WORK / name)
            copies.append([row, name])
    save(request['to'], {'rows': rows, 'copies': copies})
    return {'odd': odd}


def pack(request):
    entries = []
    with open(WORK / request['tar'], 'wb') as raw:
        output = HashingWriter(raw)
        with tarfile.open(fileobj=output, mode='w|', format=tarfile.PAX_FORMAT) as tar:
            for (volume, path, _, _, uid, gid, mode), copy in load(request['from']):
                try:
                    stream = open(WORK / copy if copy else VOLUMES / volume / path, 'rb')
                except FileNotFoundError:
                    continue  # Deleted since it was listed.
                with stream:
                    info = os.fstat(stream.fileno())
                    member = tarfile.TarInfo(f'{volume}/{path}')
                    member.size, member.mtime = info.st_size, info.st_mtime
                    member.uid, member.gid, member.mode = uid, gid, mode
                    reader = HashingReader(stream, info.st_size)
                    tar.addfile(member, reader)
                    after = os.fstat(stream.fileno())
                if reader.short or (after.st_size, after.st_mtime_ns) != (info.st_size, info.st_mtime_ns):
                    continue  # Being written. The next pass takes it again.
                entries.append({'volume': volume, 'path': path, 'size': info.st_size,
                                'mtime_ns': info.st_mtime_ns, 'sha256': reader.sha.hexdigest()})
    save(request['to'], {'size': (WORK / request['tar']).stat().st_size,
                         'md5': output.md5.hexdigest(), 'files': entries})
    return {}


def owners(request):
    return {'owners': [[base.name, info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)]
                       for base in sorted(VOLUMES.iterdir()) for info in [base.stat()]],
            'free': min(shutil.disk_usage(base).free for base in VOLUMES.iterdir())}


def own(request):
    for volume, uid, gid, mode in request['owners']:
        os.chown(VOLUMES / volume, uid, gid)
        os.chmod(VOLUMES / volume, mode)
    return {}


def extract(request):
    wanted = {f'{row[0]}/{row[1]}': row for row in load(request['from'])}
    with tarfile.open(WORK / request['tar'], 'r|') as tar:
        for member in tar:
            if member.name in wanted:
                restore(tar.extractfile(member), *wanted.pop(member.name))
    if wanted:
        raise ValueError(f'the pack lacks {len(wanted)} files, such as {min(wanted)}')
    return {}


def restore(stream, volume, path, size, mtime, uid, gid, mode, sha):
    base = VOLUMES / volume
    target = base / path
    for parent in reversed(target.relative_to(base).parents[:-1]):
        directory = base / parent
        if not directory.is_dir():
            directory.mkdir()
            os.chmod(directory, 0o755)
            os.chown(directory, uid, gid)
    digest = hashlib.sha256()
    with open(target, 'wb') as output:
        while data := stream.read(MB):
            digest.update(data)
            output.write(data)
    if digest.hexdigest() != sha:
        target.unlink()
        raise ValueError(f'{path} is damaged in the pack')
    os.chown(target, uid, gid)
    os.chmod(target, mode)
    # The time goes last: size and time together mean that the file is complete.
    os.utime(target, ns=(mtime, mtime))


if __name__ == '__main__':
    os.umask(0o077)
    actions = {f.__name__: f for f in (scan, remember, freeze, pack, owners, own, extract)}
    for line in sys.stdin:
        request = json.loads(line)
        try:
            answer = actions[request['do']](request)
        except Exception as error:
            answer = {'error': f'{type(error).__name__}: {error}'}
        print(json.dumps(answer), flush=True)
