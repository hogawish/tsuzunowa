"""Synthetic test of the daily backup: send, lose everything, restore elsewhere.

Run from the repository root: python3 hosting/backup/test_daily.py
Needs a local Docker daemon and Python 3.11+. The remote is a local folder.
Creates only uniquely named resources and publishes no ports. The two halves do
not depend on each other and run at the same time; name one to run it alone.
"""
import datetime
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
PG_IMAGE = os.environ.get('BACKUP_TEST_PG_IMAGE', 'postgres:17-alpine')
HELPER = os.environ.get('BACKUP_HELPER_IMAGE', 'python:3.13-alpine')
RCLONE_IMAGE = 'rclone/rclone:1.76.1'
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('daily', HERE / 'daily.py')
daily = importlib.util.module_from_spec(spec)
spec.loader.exec_module(daily)

UNFINISHED, SUSPENDED = 'tsuzunowa_restore_in_progress', 'suspended-accounts.txt'
FROM_BACKUP = 'suspended-accounts.from-backup.txt'
base = 'daily-test-' + uuid.uuid4().hex[:12]
scratch = Path(tempfile.mkdtemp(prefix=base, dir=os.environ.get('BACKUP_TEST_DIR')))
store = scratch / 'remote'
containers, volumes = [], []
# Lists content, time and owner of every file, as the server would see them.
LOOK = '''
import hashlib, json, os, pathlib
root = pathlib.Path('/data')
print(json.dumps({str(p.relative_to(root)): [hashlib.sha256(p.read_bytes()).hexdigest(), s.st_mtime_ns,
      s.st_uid, s.st_gid, s.st_mode] for p in root.rglob('*') if p.is_file() for s in [p.stat()]}))
'''
WRITE = '''
import json, os, pathlib, sys
for path, size, text, old in json.load(sys.stdin):
    target = pathlib.Path('/data') / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(os.urandom(size) if text is None else text.encode())
    for p in (target, target.parent, '/data/files'):
        os.chown(p, 1000, 1000)
    if old:
        os.utime(target, ns=(1700000000123456789, 1700000000123456789))
'''


def run(*args, ok=True, **kwargs):
    result = subprocess.run([str(a) for a in args], text=True, capture_output=True, **kwargs)
    if ok and result.returncode:
        raise AssertionError(f'{args}: {result.stdout}\n{result.stderr}')
    return result


def docker(*args, **kwargs):
    return run('docker', *args, **kwargs).stdout.strip()


def remove(*names, kind='container'):
    for name in names:
        docker(*(('rm', '-f', name) if kind == 'container' else ('volume', 'rm', name)))


# Runs daily.py and kills it right after the n-th change to the databases, or after
# the one that contains a text.
KILL = '''
import os, runpy, signal, subprocess, sys
script, stop, sys.argv = sys.argv[1], sys.argv[2], sys.argv[1:2] + sys.argv[3:]
original, seen = subprocess.run, 0
def run(args, **kwargs):
    global seen
    result = original(args, **kwargs)
    sql = (kwargs.get('input') or b'').decode(errors='replace')
    if 'psql' in args and sql.startswith(('CREATE DATABASE', 'DROP DATABASE', 'ALTER DATABASE', 'COMMENT ON')):
        seen += 1
        if stop == str(seen) or not stop.isdigit() and stop in sql:
            print('KILLED AFTER ' + sql, flush=True)
            os.kill(os.getpid(), signal.SIGKILL)
    return result
subprocess.run = run
runpy.run_path(script, run_name='__main__')
'''


class Stack:
    """The same names every time, as a recovery on another machine has them."""
    project = base
    pg, writer = base + '-postgres', base + '-server'
    volume, data = base + '-uploads', base + '-pg'

    def __init__(self, name):
        label = f'com.docker.compose.project={self.project}'
        for volume in (self.volume, self.data):
            docker('volume', 'create', '--label', label, volume)
            volumes.append(volume)
        docker('run', '-d', '--name', self.pg, '--network', 'none', '--label', label,
               '--label', 'com.docker.compose.service=postgres', '-e', 'POSTGRES_USER=synthetic',
               '-e', 'POSTGRES_DB=synthetic', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
               '-v', f'{self.data}:/var/lib/postgresql/data', PG_IMAGE)
        containers.append(self.pg)
        docker('create', '--name', self.writer, '--network', 'none', '--label', label,
               '--label', 'com.docker.compose.service=server', '-v', f'{self.volume}:/data',
               HELPER, 'sleep', '3600')
        containers.append(self.writer)
        self.backups = scratch / name
        self.status = scratch / (name + '-status')
        self.env = dict(os.environ, BACKUP_CONFIG='/nonexistent', BACKUP_REMOTE=f':local:{store}',
                        BACKUP_DIR=str(self.backups), BACKUP_PROJECT=self.project, BACKUP_POSTGRES=self.pg,
                        BACKUP_WRITERS=self.writer, BACKUP_VOLUMES=self.volume, BACKUP_MIN_FREE_GB='0',
                        BACKUP_PACK_MB='1', BACKUP_RCLONE=str(scratch / 'rclone'), BACKUP_HELPER_IMAGE=HELPER,
                        BACKUP_STATUS_DIR=str(self.status))
        for _ in range(90):
            if run('docker', 'exec', self.pg, 'sh', '-c', 'test "$(head -n 1 "$PGDATA/postmaster.pid")" = 1 '
                   '&& pg_isready -U synthetic -d synthetic', ok=False).returncode == 0:
                break
            time.sleep(1)

    def destroy(self):
        remove(self.writer, self.pg)
        remove(self.volume, self.data, kind='volume')

    def sql(self, text):
        return docker('exec', self.pg, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'synthetic',
                      '-d', 'synthetic', '-c', text)

    def inside(self, *command, **kwargs):
        return docker('run', '--rm', '-i', '--network', 'none', '-v', f'{self.volume}:/data', HELPER,
                      *command, **kwargs)

    def put(self, *files):
        """files: (path, size of random content, or None, text, whether it is old)"""
        self.inside('python', '-c', WRITE, input=json.dumps(files))
        self.sql('INSERT INTO uploads VALUES ' + ','.join(f"('{f[0]}', now(), 'primary')" for f in files)
                 + ' ON CONFLICT DO NOTHING')

    def contents(self):
        return json.loads(self.inside('python', '-c', LOOK))

    def tool(self, *args, ok=True, **extra):
        result = run(sys.executable, HERE / 'daily.py', *args, env=dict(self.env, **extra), ok=False)
        assert (result.returncode == 0) == ok, result.stdout + result.stderr
        assert docker('inspect', '-f', '{{.State.Paused}}', self.writer) == 'false'
        return result.stdout + result.stderr

    def killed(self, stop, *args):
        """Kills the tool after a change to the databases. None if it ended before."""
        result = run(sys.executable, '-B', '-c', KILL, HERE / 'daily.py', stop, *args, env=self.env, ok=False)
        found = [line for line in result.stdout.splitlines() if line.startswith('KILLED AFTER ')]
        assert found or result.returncode == 0, result.stdout + result.stderr
        return found[0] if found else None

    def maintain(self, *statements):
        for statement in statements:
            docker('exec', self.pg, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'synthetic',
                   '-d', 'postgres', '-c', statement)

    def empty(self):
        """As a new installation."""
        self.maintain('DROP DATABASE IF EXISTS synthetic WITH (FORCE)',
                      f'DROP DATABASE IF EXISTS {UNFINISHED} WITH (FORCE)', 'CREATE DATABASE synthetic')
        self.inside('sh', '-c', 'rm -r /data/* 2>/dev/null; true')
        for name in (SUSPENDED, FROM_BACKUP):
            (self.backups / name).unlink(missing_ok=True)

    def databases(self):
        return set(docker('exec', self.pg, 'psql', '-XAtq', '-U', 'synthetic', '-d', 'postgres', '-c',
                          'SELECT datname FROM pg_database WHERE NOT datistemplate').split())

    def backup(self, **extra):
        output = self.tool('run', **extra)
        time.sleep(1.1)  # Days are named to the second.
        return output

    def latest(self):
        return max(p.name for p in (self.backups / 'daily' / 'generations').iterdir())

    def history(self):
        return [json.loads(line) for line in (self.backups / 'daily' / 'history.jsonl').read_text().splitlines()]

    def shown(self):
        """What the server gets to see."""
        file = self.status / 'status.json'
        assert [p.name for p in self.status.iterdir()] == [file.name]
        assert (self.status.stat().st_mode & 0o777, file.stat().st_mode & 0o777) == (0o755, 0o644)
        return json.loads(file.read_text())


def tars():
    return {p.name: p.stat().st_mtime_ns for p in (store / 'packs').glob('*.tar')}


def days():
    return sorted(p.parent.name for p in (store / 'days').glob('*/COMPLETE'))


def pack_of(day, path):
    lines = (store / 'days' / day / 'attachments.tsv').read_text().splitlines()
    return store / 'packs' / (next(l for l in lines if path in l).split('\t')[-1] + '.tar')


def flip(path, position):
    data = bytearray(path.read_bytes())
    data[position] ^= 1
    path.write_bytes(data)


def check_retention():
    start = datetime.date(2026, 12, 31)
    names = [(start - datetime.timedelta(n)).strftime('%Y-%m-%d_043000') for n in range(400)]
    keep = daily.kept(names, 7, 4, 6)
    assert set(names[:7]) <= keep and '2026-07-31_043000' in keep and '2026-06-30_043000' not in keep
    assert len(keep) < 7 + 4 + 6, sorted(keep)
    # A server that stood still keeps what it has.
    assert daily.kept(['2020-01-01_043000'], 7, 4, 6) == {'2020-01-01_043000'}
    assert daily.kept(['2027-01-01_010000', '2027-01-01_020000'], 7, 4, 6) == {'2027-01-01_020000'}
    for path in ('files/a b/c.pdf', 'files/資料.txt', 'tab\there', '"quoted"', 'bad\udcff'):
        assert daily.unquote(daily.quote(path)) == path and '\t' not in daily.quote(path)


def begin():
    holder = docker('create', RCLONE_IMAGE)
    containers.append(holder)
    docker('cp', f'{holder}:/usr/local/bin/rclone', scratch / 'rclone')
    one = Stack('one')
    docker('start', one.writer)
    one.sql('CREATE TABLE uploads(path text PRIMARY KEY, uploaded_at timestamptz, storage_id text);'
            'CREATE TABLE empty_table(id int)')
    assert 'no complete backup' in one.tool('status', ok=False)
    one.put(*[(f'files/ws/file{n}.bin', 400_000, None, True) for n in range(6)],
            ('files/ws/large.bin', 3_000_000, None, True), ('files/ws/見積 "1".txt', 0, 'synthetic', True),
            ('files/ws/empty', 0, '', True), ('files/ws/fresh.txt', 0, 'just uploaded', False))
    print(one.backup())
    first, first_state = one.latest(), one.contents()
    first_packs = tars()
    assert len(first_packs) > 3 and days() == [first]
    assert one.history()[-1]['paused_seconds'] > 0
    one.tool('status')
    assert 'TOO OLD' in one.tool('status', ok=False, BACKUP_MAX_AGE_HOURS='0')
    # The older restore test reads the same kind of generation.
    run('sh', HERE / 'restore-test.sh', one.backups / 'daily' / 'generations' / first)
    # It becomes yesterday's backup, as far as the names tell.
    yesterday = (datetime.date.today() - datetime.timedelta(1)).isoformat() + '_043000'
    (store / 'days' / first).rename(store / 'days' / yesterday)
    return one, yesterday, first_state, first_packs


def faults():
    one, first, _, _ = begin()
    one.backup()
    shown = one.shown()
    assert shown['days'] == days() and shown['last_success'] == one.history()[-1]['epoch']
    assert shown['runs'][-1]['sent_bytes'] == one.history()[-1]['sent_bytes']

    print('== Two at once')
    with open(one.backups / 'daily' / 'run.lock', 'w') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        assert 'Another backup or restore is running' in one.tool('run', ok=False)
    assert one.history()[-1]['result'] == 'success'

    print('== No disk space')
    before, last = one.contents(), one.latest()
    assert 'Not enough disk space' in one.tool('run', ok=False, BACKUP_MIN_FREE_GB='999999')
    assert 'The last run failed' in one.tool('status', ok=False)
    assert one.contents() == before and days()[-1] == last
    assert one.shown()['runs'][-1]['error'].startswith('Not enough disk space')
    assert one.shown()['last_success'] == shown['last_success'] and one.shown()['days'] == days()

    print('== What the server sees tells nothing about files, paths or the remote')
    broken = scratch / 'broken-rclone'
    broken.write_text('#!/bin/sh\necho "secret-file.bin token=abc" >&2\nexit 1\n')
    broken.chmod(0o755)
    assert 'secret-file' in one.tool('run', ok=False, BACKUP_RCLONE=str(broken))
    assert one.shown()['runs'][-1]['error'] == 'broken-rclone lsf failed (1)'
    text = json.dumps(one.shown())
    assert not [word for word in ('secret', 'token', str(scratch), 'files/', ':local:') if word in text], text
    assert 'could not be written' in one.tool('run', ok=False, BACKUP_RCLONE=str(broken),
                                              BACKUP_STATUS_DIR='/proc/nowhere')
    assert len(one.shown()['runs']) + 1 == len(one.history())

    print('== Killed while sending, and while the server is paused')
    one.put(*[(f'files/ws/file{n}.bin', 600_000, None, True) for n in range(20, 26)])
    slow = scratch / 'slow-rclone'
    slow.write_text(f'#!/bin/sh\n[ "$1" != copyto ] || sleep 0.5\nexec {scratch}/rclone "$@"\n')
    slow.chmod(0o755)
    for sent in (signal.SIGKILL, signal.SIGTERM):
        process = subprocess.Popen([sys.executable, HERE / 'daily.py', 'run'], stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, env=dict(one.env, BACKUP_RCLONE=str(slow)))
        goal = len(tars()) + 2
        while len(tars()) < goal:
            assert process.poll() is None
            time.sleep(0.05)
        process.send_signal(sent)
        assert process.wait() != 0
    assert days()[-1] == last
    docker('pause', one.writer)
    (one.backups / 'daily' / 'paused').write_text(one.writer + '\n')
    one.tool('resume')
    one.backup()
    assert 0 < one.history()[-1]['sent_files'] < 6, 'the packs that were sent are used'
    # An interrupted upload leaves a pack without an index; it is gone now.
    assert {p.stem for p in (store / 'packs').glob('*.tar')} == {p.stem for p in (store / 'packs').glob('*.json')}

    print('== A damaged pack is noticed, and sent again')
    broken = pack_of(one.latest(), 'file5.bin')
    flip(broken, 5000)
    output = one.backup()
    assert 'missing or damaged on the remote' in output and f'Affected days: {first}. ' in output, output
    assert pack_of(one.latest(), 'file5.bin') != broken


def recovery():
    one, first, first_state, first_packs = begin()

    print('== Unchanged attachments are not sent again')
    one.backup()
    assert tars() == first_packs and one.history()[-1]['sent_files'] == 0
    assert days() == [first, one.latest()]

    print('== Deleted, damaged and new files leave the earlier days alone')
    one.inside('rm', '/data/files/ws/file1.bin', '/data/files/ws/file2.bin')
    one.sql("DELETE FROM uploads WHERE path = 'files/ws/file1.bin'")
    one.put(('files/ws/file3.bin', 0, 'damaged', False), ('files/ws/added.bin', 0, 'added', True))
    output = one.backup()
    assert '1 of 10 attachments in the database are not on the disk' in output, output
    assert one.history()[-1]['sent_files'] == 2
    assert all(tars()[name] == stamp for name, stamp in first_packs.items())
    missing = (store / 'days' / one.latest() / 'missing-attachments.txt').read_text()
    assert missing == 'files/ws/file2.bin\n'
    assert days() == [first, one.latest()], 'one backup per day is kept'

    print('== Everything is lost; another server takes over')
    state, last = one.contents(), one.latest()
    shutil.rmtree(one.backups)
    one.destroy()
    two = Stack('two')
    assert last in two.tool('list')
    # A damaged pack stops the restore before the database is touched.
    victim = pack_of(last, 'file0.bin')
    flip(victim, 5000)
    output = two.tool('restore', ok=False)
    assert 'damaged' in output, output
    assert two.sql("SELECT count(*) FROM pg_tables WHERE schemaname = 'public'") == '0'
    flip(victim, 5000)
    # So does a kill. The next attempt goes on, though the helper may still be at work.
    process = subprocess.Popen([sys.executable, '-u', HERE / 'daily.py', 'restore'], env=two.env, text=True,
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    while 'pack 2' not in process.stdout.readline():
        assert process.poll() is None
    process.kill()
    process.wait()
    print(two.tool('restore'))
    assert two.contents() == state
    assert two.sql('SELECT count(*) FROM uploads') == str(len(state) + 1)
    assert 'already holds data' in two.tool('restore', ok=False)
    docker('start', two.writer)
    assert 'is running' in two.tool('restore', ok=False)
    # The new server goes on with the same remote, and sends nothing again.
    two.backup()
    assert two.history()[-1]['sent_files'] == 0
    two.destroy()

    print('== An earlier day still has what was deleted and damaged later')
    three = Stack('three')
    three.tool('restore', first)
    assert three.contents() == first_state


def restarts():
    """A restore of an earlier day that stops anywhere is completed by the same command."""
    one, first, first_state, _ = begin()
    (one.backups / SUSPENDED).write_text('synthetic list\n')
    one.put(('files/ws/later.bin', 0, 'later', True))
    one.backup()
    docker('stop', '-t', '0', one.writer)

    def complete(output):
        assert f'Restored {first}' in output, output
        assert one.contents() == first_state
        assert one.sql('SELECT count(*) FROM uploads') == str(len(first_state))
        assert (one.backups / SUSPENDED).read_text() == 'synthetic list\n'
        assert one.databases() == {'postgres', 'synthetic'}
        assert 'already holds data' in one.tool('restore', first, ok=False)

    print('== The list of suspended accounts cannot be fetched')
    one.empty()
    broken = scratch / 'no-list-rclone'
    broken.write_text(f'#!/bin/sh\ncase "$*" in *{SUSPENDED}*) exit 1 ;; esac\nexec {scratch}/rclone "$@"\n')
    broken.chmod(0o755)
    one.tool('restore', first, ok=False, BACKUP_RCLONE=str(broken))
    assert not (one.backups / SUSPENDED).exists()
    complete(one.tool('restore', first))

    print('== Killed when only the verified temporary database is left')
    one.empty()
    assert one.killed('DROP DATABASE "synthetic"', 'restore', first)
    assert one.databases() == {'postgres', UNFINISHED}
    # Another day does not replace it.
    assert 'almost done' in one.tool('restore', one.latest(), ok=False)
    complete(one.tool('restore', first))

    print('== The same, as a version without marks left it')
    one.empty()
    assert one.killed('DROP DATABASE "synthetic"', 'restore', first)
    one.maintain(f'COMMENT ON DATABASE {UNFINISHED} IS NULL')
    assert one.databases() == {'postgres', UNFINISHED}
    complete(one.tool('restore', first))

    print('== A list of suspended accounts that is here already stays')
    for stop in (None, 'RENAME TO', 'COMMENT ON DATABASE "synthetic" IS NULL'):
        one.empty()
        here, other = one.backups / SUSPENDED, one.backups / FROM_BACKUP
        here.write_text('newer list\n')
        here.chmod(0o640)
        if stop:
            assert one.killed(stop, 'restore', first)
        if stop != 'COMMENT ON DATABASE "synthetic" IS NULL':
            # Also when an earlier attempt had put it there before it stopped.
            if stop:
                other.write_text('synthetic list\n')
            output = one.tool('restore', first)
            assert 'two lists of suspended accounts' in output and f'Restored {first}' in output, output
        assert here.read_text() == 'newer list\n' and other.read_text() == 'synthetic list\n'
        assert [p.stat().st_mode & 0o777 for p in (here, other)] == [0o640, 0o640]
        assert one.contents() == first_state
    one.empty()
    here.write_text('synthetic list\n')
    assert 'two lists' not in one.tool('restore', first) and not other.exists()
    assert here.read_text() == 'synthetic list\n'

    print('== Killed after every other change to the databases')
    for number in range(1, 30):
        one.empty()
        stopped = one.killed(str(number), 'restore', first)
        if not stopped:
            break
        print('  ', stopped)
        output = one.tool('restore', first, ok='COMMENT ON DATABASE "synthetic" IS NULL' not in stopped)
        if 'already holds data' not in output:
            complete(output)
        assert (one.backups / SUSPENDED).is_file() and one.contents() == first_state
    assert number > 6, number

    print('== Without a day, it goes on with the one it began')
    one.empty()
    assert one.killed('RENAME TO', 'restore', first)
    complete(one.tool('restore'))

    print('== What is not from a restore stays')
    one.empty()
    one.maintain(f'CREATE DATABASE {UNFINISHED}')
    docker('exec', one.pg, 'psql', '-U', 'synthetic', '-d', UNFINISHED, '-c', 'CREATE TABLE someone(id int)')
    assert 'nothing tells' in one.tool('restore', first, ok=False)
    one.maintain('DROP DATABASE synthetic')
    assert 'already holds data' in one.tool('restore', first, ok=False)
    assert one.databases() == {'postgres', UNFINISHED} and not one.contents()
    # A server that was started in between.
    one.empty()
    assert one.killed('RENAME TO', 'restore', first)
    one.sql("INSERT INTO uploads VALUES ('new', now(), 'primary')")
    assert 'already holds data' in one.tool('restore', first, ok=False)
    assert one.sql("SELECT count(*) FROM uploads WHERE path = 'new'") == '1'
    # An attachment with a name from the backup. The second attempt is no less careful.
    one.empty()
    one.inside('python', '-c', WRITE, input=json.dumps([('files/ws/file1.bin', 0, 'of someone', False)]))
    before = one.contents()
    for _ in range(2):
        assert 'differ from the backup' in one.tool('restore', first, ok=False)
        assert one.contents() == before


if len(sys.argv) == 1:
    check_retention()
    parts = [subprocess.Popen([sys.executable, '-u', __file__, name]) for name in ('faults', 'recovery', 'restarts')]
    shutil.rmtree(scratch)
    if any([part.wait() for part in parts]):
        sys.exit('FAILED')
    print('PASS: unchanged, deleted and damaged attachments, two at once, no space, interruption, '
          'damaged pack, recovery on another server and of an earlier day, and a restore that stops anywhere')
    sys.exit()

try:
    {'faults': faults, 'recovery': recovery, 'restarts': restarts}[sys.argv[1]]()
finally:
    for name in containers:
        run('docker', 'rm', '-f', name, ok=False)
    for name in volumes:
        run('docker', 'volume', 'rm', name, ok=False)
    shutil.rmtree(scratch)
