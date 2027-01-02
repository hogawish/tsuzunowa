#!/usr/bin/env python3
"""Daily backup to an rclone remote, and the restore from it. See DAILY.md.

Runs on the Docker host. Needs Python 3.11+, Docker and rclone. Attachments are
read and written in a helper container, see volumes.py. This never reads
rclone's configuration: that stays between rclone and the operator.
"""
import collections
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import signal
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
CONFIG = Path(os.environ.get('BACKUP_CONFIG', '/etc/tsuzunowa-backup.conf'))
DEFAULTS = {
    'BACKUP_REMOTE': '',
    'BACKUP_DIR': '/var/backups/tsuzunowa',
    'BACKUP_PROJECT': 'tsuzunowa',
    'BACKUP_POSTGRES': 'tsuzunowa-postgres-1',
    'BACKUP_WRITERS': 'tsuzunowa-server-1',
    'BACKUP_VOLUMES': 'tsuzunowa_uploads',
    'BACKUP_KEEP_DAILY': '7',
    'BACKUP_KEEP_WEEKLY': '4',
    'BACKUP_KEEP_MONTHLY': '6',
    'BACKUP_KEEP_LOCAL': '2',
    'BACKUP_MIN_FREE_GB': '10',
    'BACKUP_PACK_MB': '1024',
    'BACKUP_MAX_AGE_HOURS': '36',
    'BACKUP_STATUS_DIR': '/var/lib/tsuzunowa-backup-status',
    'BACKUP_RCLONE': 'rclone',
    'BACKUP_HELPER_IMAGE': 'python:3.13-alpine',
}
GENERATION = re.compile(r'\d{4}-\d{2}-\d{2}_\d{6}')
# The server is never held longer than this, whatever else goes wrong.
PAUSE_LIMIT = 60
# What the server may read, see write_status.
STATUS_RUNS, STATUS_WARNINGS, STATUS_TEXT = 100, 10, 300
MB = 1024 * 1024


class Failure(Exception):
    """Something the operator should read without a traceback.

    `shared` is what people who look at the server's screen may read: no path, no
    name of a file, and nothing that another program printed. True if the whole
    text is like that. Without it they only learn that there was an error.
    """

    def __init__(self, text, shared=None):
        super().__init__(text)
        self.shared = text if shared is True else shared


def say(message):
    print(message, flush=True)


def run(*args, ok=(0,), **kwargs):
    kwargs.setdefault('stdout', subprocess.PIPE)
    result = subprocess.run([str(a) for a in args], stderr=subprocess.PIPE, **kwargs)
    if ok is not None and result.returncode not in ok:
        detail = result.stderr.decode(errors='replace').strip()[-2000:]
        raise Failure(f'{args[0]} {args[1]} failed ({result.returncode}): {detail}',
                      f'{Path(args[0]).name} {Path(args[1]).name} failed ({result.returncode})')
    return result


def docker(*args, **kwargs):
    output = run('docker', *args, **kwargs).stdout
    return output.decode().strip() if output is not None else ''


def size_text(count):
    return f'{count / 1024 ** 3:.1f} GiB' if count >= 1024 ** 3 else f'{count / MB:.1f} MiB'


def write_atomic(path, text):
    part = path.with_name(path.name + '.part')
    part.write_text(text, encoding='utf-8', errors='surrogateescape')
    os.replace(part, path)


def sha256_of(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def quote(path):
    """A path as one TSV field. Almost every path stays as it is."""
    return json.dumps(path) if path.startswith('"') or not path.isprintable() else path


def unquote(field):
    return json.loads(field) if field.startswith('"') else field


def kept(names, daily, weekly, monthly):
    """The newest generation of each of the last days, weeks and months."""
    result = set()
    for count, form in ((daily, '%Y-%m-%d'), (weekly, '%G-%V'), (monthly, '%Y-%m')):
        periods = {}
        for name in sorted(names, reverse=True):
            day = datetime.datetime.strptime(name[:10], '%Y-%m-%d')
            periods.setdefault(day.strftime(form), name)
        result.update(list(periods.values())[:count])
    if names:
        result.add(max(names))
    return result


class Settings:
    def __init__(self):
        values = dict(DEFAULTS)
        if CONFIG.is_file():
            for line in CONFIG.read_text().splitlines():
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                name, separator, value = line.partition('=')
                if not separator or name not in DEFAULTS:
                    raise Failure(f'{CONFIG}: unknown setting: {name}')
                values[name] = value.strip().strip('"\'')
        values.update({k: v for k, v in os.environ.items() if k in DEFAULTS})
        self.remote = values['BACKUP_REMOTE'].rstrip('/')
        if ':' not in self.remote:
            raise Failure(f'Set BACKUP_REMOTE in {CONFIG}, for example drive:tsuzunowa-backup')
        self.top = Path(values['BACKUP_DIR']).absolute()
        self.root = self.top / 'daily'
        self.project = values['BACKUP_PROJECT']
        self.postgres = values['BACKUP_POSTGRES']
        self.writers = values['BACKUP_WRITERS'].split()
        self.volumes = values['BACKUP_VOLUMES'].split()
        self.rclone = values['BACKUP_RCLONE']
        self.helper_image = values['BACKUP_HELPER_IMAGE']
        self.helper_name = f'{self.project}-backup-helper'
        numbers = {}
        for name in ('KEEP_DAILY', 'KEEP_WEEKLY', 'KEEP_MONTHLY', 'KEEP_LOCAL',
                     'MIN_FREE_GB', 'PACK_MB', 'MAX_AGE_HOURS'):
            if not values['BACKUP_' + name].isdigit():
                raise Failure(f'BACKUP_{name} must be a whole number')
            numbers[name] = int(values['BACKUP_' + name])
        if not (numbers['KEEP_DAILY'] and numbers['PACK_MB'] and numbers['KEEP_LOCAL']):
            raise Failure('BACKUP_KEEP_DAILY, BACKUP_KEEP_LOCAL and BACKUP_PACK_MB must be at least 1')
        self.keep = (numbers['KEEP_DAILY'], numbers['KEEP_WEEKLY'], numbers['KEEP_MONTHLY'])
        self.keep_local = numbers['KEEP_LOCAL']
        self.min_free = numbers['MIN_FREE_GB'] * 1024 ** 3
        self.pack_size = numbers['PACK_MB'] * MB
        self.max_age = numbers['MAX_AGE_HOURS'] * 3600
        self.status_dir = Path(values['BACKUP_STATUS_DIR']).absolute() if values['BACKUP_STATUS_DIR'] else None
        if self.status_dir and self.status_dir.is_relative_to(self.top):
            raise Failure('BACKUP_STATUS_DIR must not be in BACKUP_DIR, which only the backup may read')


File = collections.namedtuple('File', 'size mtime_ns uid gid mode')


class Helper:
    """The container that reads and writes the volumes. It stays up for a run."""

    def __init__(self, settings, work, writable=False):
        self.work = work
        mounts = [f'type=bind,src={work},dst=/work', f'type=bind,src={HERE},dst=/scripts,readonly']
        mounts += [f'type=volume,src={v},dst=/volumes/{v}' + ('' if writable else ',readonly')
                   for v in settings.volumes]
        user = [] if writable else ['--user', f'{os.getuid()}:{os.getgid()}']
        self.process = subprocess.Popen(
            ['docker', 'run', '--rm', '-i', '--name', settings.helper_name, '--network', 'none', '--read-only', *user,
             *(part for mount in mounts for part in ('--mount', mount)),
             settings.helper_image, 'python', '-B', '/scripts/volumes.py'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def __call__(self, action, **request):
        try:
            self.process.stdin.write(json.dumps({'do': action, **request}).encode() + b'\n')
            self.process.stdin.flush()
        except BrokenPipeError:
            pass
        line = self.process.stdout.readline()
        if not line:
            raise Failure('The helper container stopped', True)
        answer = json.loads(line)
        if 'error' in answer:
            raise Failure(f'Attachments: {answer["error"]}', 'An attachment could not be read')
        return answer

    def read(self, name):
        return json.loads((self.work / name).read_text())

    def write(self, name, value):
        (self.work / name).write_text(json.dumps(value))

    def close(self):
        # Its input ends, and so does the helper.
        self.process.stdin.close()
        try:
            self.process.wait(30)
        except subprocess.TimeoutExpired:
            self.process.kill()


class Backup:
    def __init__(self, settings):
        self.s = settings
        self.root = settings.root
        self.indexes = self.root / 'packs'
        self.generations = self.root / 'generations'
        self.work = self.root / 'work'
        self.paused_file = self.root / 'paused'
        self.helper = None
        self.warnings = []
        self.sent_bytes = 0
        self.sent_files = 0
        self.pause_seconds = None

    # --- small helpers ---------------------------------------------------

    def rclone(self, *args, **kwargs):
        env = dict(os.environ)
        env.setdefault('RCLONE_DRIVE_CHUNK_SIZE', '128M')
        env.setdefault('RCLONE_DRIVE_STOP_ON_UPLOAD_LIMIT', 'true')
        return run(self.s.rclone, *args, env=env, **kwargs)

    def remote(self, path=''):
        if not path:
            return self.s.remote
        return self.s.remote + ('' if self.s.remote.endswith(':') else '/') + path

    def listing(self, path, *flags):
        result = self.rclone('lsjson', '--files-only', *flags, self.remote(path), ok=(0, 3))
        return [] if result.returncode == 3 else json.loads(result.stdout)

    def progress(self, message):
        say(message)
        write_atomic(self.root / 'progress', f'{time.strftime("%H:%M:%S")} {message}\n')

    def warn(self, message):
        self.warnings.append(message)
        say('ATTENTION: ' + message)

    def prepare(self):
        os.umask(0o077)
        for directory in (self.s.top, self.root, self.indexes, self.generations):
            directory.mkdir(parents=True, exist_ok=True)
        os.chmod(self.s.top, 0o700)

    @contextlib.contextmanager
    def lock(self):
        """Held by the process, so a crash or power loss leaves nothing stale."""
        self.prepare()
        with open(self.root / 'run.lock', 'w') as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Failure('Another backup or restore is running. Nothing was started.') from None
            os.set_inheritable(handle.fileno(), False)
            self.resume()
            # A run that was killed can leave its helper at work.
            self.remove_helper()
            if self.work.exists():
                shutil.rmtree(self.work)
            self.work.mkdir()
            try:
                yield
            finally:
                if self.helper:
                    self.helper.close()
            shutil.rmtree(self.work)

    def remove_helper(self):
        for _ in range(60):
            run('docker', 'rm', '-f', self.s.helper_name, ok=None)
            if run('docker', 'container', 'inspect', self.s.helper_name, ok=None).returncode:
                return
            time.sleep(0.5)
        raise Failure(f'The container {self.s.helper_name} of an earlier run cannot be removed')

    def container(self, name):
        return json.loads(docker('inspect', '--type', 'container', name))[0]

    def check_volume(self, name):
        # Looked up first: mounting a name that does not exist would create it.
        volume = json.loads(docker('volume', 'inspect', name))[0]
        if (volume['Labels'] or {}).get('com.docker.compose.project') != self.s.project:
            raise Failure(f'Volume {name} does not belong to project {self.s.project}')

    def check_containers(self):
        postgres = self.container(self.s.postgres)
        labels = postgres['Config']['Labels']
        if (labels.get('com.docker.compose.project'), labels.get('com.docker.compose.service')) \
                != (self.s.project, 'postgres'):
            raise Failure(f'{self.s.postgres} is not the database of project {self.s.project}')
        mounted = set()
        for name in self.s.writers:
            writer = self.container(name)
            if writer['Config']['Labels'].get('com.docker.compose.project') != self.s.project:
                raise Failure(f'{name} does not belong to project {self.s.project}')
            mounted.update(mount.get('Name') for mount in writer['Mounts'])
        for volume in self.s.volumes:
            self.check_volume(volume)
            if volume not in mounted:
                raise Failure(f'Volume {volume} is not used by {" ".join(self.s.writers)}')
            users = docker('ps', '--filter', f'volume={volume}', '--format', '{{.Names}}').split()
            others = set(users) - set(self.s.writers)
            if others:
                raise Failure(f'Volume {volume} is also in use by {", ".join(sorted(others))}')
        variables = dict(v.split('=', 1) for v in postgres['Config']['Env'] if '=' in v)
        self.role = variables['POSTGRES_USER']
        self.database = variables.get('POSTGRES_DB', self.role)
        return postgres

    def psql(self, sql, database=None):
        result = run('docker', 'exec', '-i', self.s.postgres, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1',
                     '-U', self.role, '-d', database or self.database,
                     input=sql.encode())
        return result.stdout.decode(errors='surrogateescape')

    # --- the moment both halves are taken ---------------------------------

    def resume(self):
        if not self.paused_file.exists():
            return
        for name in self.paused_file.read_text().split():
            state = run('docker', 'inspect', '-f', '{{.State.Paused}}', name, ok=None)
            if state.returncode == 0 and state.stdout.decode().strip() == 'true':
                docker('unpause', name)
                say(f'Resumed {name}')
        self.paused_file.unlink()

    @staticmethod
    def table(rows):
        """(volume, path) -> File"""
        return {(row[0], row[1]): File(*row[2:]) for row in rows}

    def scan_all(self):
        """Every file by name, size and time, without opening any."""
        self.odd = self.helper('scan', to='scan.json')['odd']
        return self.table(self.helper.read('scan.json'))

    def start_session(self):
        return subprocess.Popen(
            ['docker', 'exec', '-i', self.s.postgres, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1',
             '-U', self.role, '-d', self.database],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    @staticmethod
    def ask(session, sql, seconds):
        session.stdin.write(sql.encode() + b'\n')
        session.stdin.flush()
        if not select.select([session.stdout], [], [], seconds)[0]:
            raise Failure('The database did not answer in time', True)
        answer = session.stdout.readline().decode().strip()
        if not answer:
            raise Failure('The database closed the connection', True)
        return answer

    def freeze(self, session, packed):
        """Pause the server, fix the database snapshot and the file list, resume.

        Files that are not in a pack yet are copied, so that the server may delete
        them right after. Those are only the ones of the last minutes.
        """
        self.helper.write('known.json', [[*key, e['size'], e['mtime_ns']] for key, e in packed.items()])
        self.helper('remember', **{'from': 'known.json'})
        # Connects and warms up before anything is held.
        self.ask(session, 'SET idle_in_transaction_session_timeout = 0; SELECT 1;', 30)
        running = []
        for name in self.s.writers:
            state = self.container(name)['State']
            if state['Running'] and not state['Paused']:
                running.append(name)
        guard = None
        started = time.monotonic()
        try:
            if running:
                write_atomic(self.paused_file, '\n'.join(running) + '\n')
                # Resumes the server even if this process is killed.
                guard = subprocess.Popen(
                    ['sh', '-c', 'sleep "$1"; shift; docker unpause "$@"', 'guard',
                     str(PAUSE_LIMIT), *running],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, start_new_session=True)
                docker('pause', *running)
            snapshot = self.ask(session, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; '
                                         'SELECT pg_export_snapshot();', 20)
            self.odd = self.helper('freeze', to='frozen.json')['odd']
        finally:
            if running:
                self.resume()
                if guard:
                    os.killpg(guard.pid, signal.SIGKILL)
                    guard.wait()
        self.pause_seconds = round(time.monotonic() - started, 2) if running else 0
        if self.pause_seconds >= PAUSE_LIMIT:
            raise Failure(f'The server was resumed after {PAUSE_LIMIT} seconds, before both halves were taken',
                          True)
        frozen = self.helper.read('frozen.json')
        return snapshot, self.table(frozen['rows']), frozen['copies']

    # --- packs -------------------------------------------------------------

    @staticmethod
    def known(key, info, packed):
        entry = packed.get(key)
        return entry if entry and (entry['size'], entry['mtime_ns']) == (info.size, info.mtime_ns) \
            else None

    def load_packs(self):
        """What the remote really holds, compared with what it should hold."""
        self.rclone('sync', '--include', '*.json', self.remote('packs'), self.indexes)
        listed = {item['Name']: item for item in self.listing('packs', '--hash', '--hash-type', 'md5')}
        packed, self.packs, self.bad_packs = {}, {}, set()
        for path in sorted(self.indexes.glob('*.json')):
            name = path.stem
            try:
                index = json.loads(path.read_text())
                item = listed.get(name + '.tar')
                good = item and item['Size'] == index['size'] and \
                    (item.get('Hashes') or {}).get('md5') == index['md5']
            except (ValueError, KeyError):
                good = False
            if not good:
                self.bad_packs.add(name)
                continue
            self.packs[name] = index
            for entry in index['files']:
                entry['pack'] = name
                packed[entry['volume'], entry['path']] = entry
        self.listed = listed
        return packed

    def send_packs(self, files, packed):
        """files: list of [[volume, path, size, mtime_ns, uid, gid, mode], copy or None]."""
        total = sum(row[2] for row, _ in files)
        done = 0
        batch, batch_size = [], 0
        for position, item in enumerate(files):
            batch.append(item)
            batch_size += item[0][2]
            following = files[position + 1][0][2] if position + 1 < len(files) else None
            if following is None or batch_size + following > self.s.pack_size:
                self.progress(f'Sending attachments: {size_text(done)} of {size_text(total)} done, '
                              f'next {len(batch)} files')
                self.send_pack(batch, packed)
                done += batch_size
                batch, batch_size = [], 0

    def send_pack(self, batch, packed):
        name = time.strftime('%Y-%m-%d_%H%M%S_') + secrets.token_hex(4)
        archive = self.work / (name + '.tar')
        self.helper.write('batch.json', batch)
        self.helper('pack', **{'from': 'batch.json', 'tar': archive.name, 'to': 'index.json'})
        index = self.helper.read('index.json')
        size, entries = index['size'], index['files']
        if not entries:
            archive.unlink()
            return
        self.rclone('copyto', '--immutable', archive, self.remote(f'packs/{name}.tar'))
        found = self.listing(f'packs/{name}.tar', '--hash', '--hash-type', 'md5')
        if len(found) != 1 or found[0]['Size'] != size or \
                (found[0].get('Hashes') or {}).get('md5') != index['md5']:
            raise Failure(f'Pack {name} arrived with a different size or MD5', True)
        archive.unlink()
        # The index makes the pack count. Without it the pack is a leftover.
        write_atomic(self.indexes / (name + '.json'), json.dumps(index))
        self.rclone('copyto', '--immutable', self.indexes / (name + '.json'),
                    self.remote(f'packs/{name}.json'))
        self.packs[name] = index
        self.listed[name + '.tar'] = found[0]
        for entry in entries:
            entry['pack'] = name
            packed[entry['volume'], entry['path']] = entry
        self.sent_files += len(entries)
        self.sent_bytes += size

    # --- a run ---------------------------------------------------------------

    def check_space(self, files, packed):
        new = [i.size for k, i in files.items() if not self.known(k, i, packed)]
        largest = max(new, default=0)
        pack = max(min(self.s.pack_size, sum(new)), largest) * 1.02 + len(new) * 1024
        database = int(self.psql('SELECT pg_database_size(current_database())'))
        needed = int(pack) + database + self.s.min_free
        free = shutil.disk_usage(self.root).free
        if free < needed:
            raise Failure(f'Not enough disk space: {size_text(free)} free in {self.root}, '
                          f'{size_text(needed)} needed. Nothing was started.',
                          f'Not enough disk space: {size_text(free)} free, {size_text(needed)} needed')
        return sum(new), len(new)

    def run(self):
        started = time.monotonic()
        postgres = self.check_containers()
        if not postgres['State']['Running']:
            raise Failure(f'{self.s.postgres} is not running', 'The database is not running')
        self.helper = Helper(self.s, self.work)
        self.progress('Comparing with the remote')
        if self.rclone('lsf', '--max-depth', '1', self.remote(), ok=(0, 3)).returncode == 3:
            say(f'Creating {self.remote()}')
        self.rclone('mkdir', self.remote('packs'))
        self.rclone('mkdir', self.remote('days'))
        packed = self.load_packs()
        files = self.scan_all()
        size, count = self.check_space(files, packed)
        say(f'{len(files)} attachments, {count} of them new ({size_text(size)})')

        # Most of the work happens here, while everyone keeps working.
        settled = time.time_ns() - 60 * 10 ** 9
        self.send_packs([[[*key, *info], None] for key, info in sorted(files.items())
                         if not self.known(key, info, packed) and info.mtime_ns < settled],
                        packed)

        name = time.strftime('%Y-%m-%d_%H%M%S')
        generation = self.work / name
        generation.mkdir()
        self.progress('Taking the database and the file list at one moment')
        session = self.start_session()
        try:
            snapshot, files, copies = self.freeze(session, packed)
            say(f'The server was paused for {self.pause_seconds} seconds')
            referenced = self.dump(generation, postgres, snapshot)
        finally:
            session.kill()
            session.wait()
        self.send_packs(sorted(copies), packed)
        rows = self.describe(generation, files, packed, referenced)
        run(sys.executable, HERE / 'files.py', 'seal', generation)
        self.publish(generation, name, rows)
        days = self.prune()
        return {'generation': name, 'days': days, 'attachments': len(rows), 'sent_files': self.sent_files,
                'sent_bytes': self.sent_bytes, 'paused_seconds': self.pause_seconds,
                'seconds': round(time.monotonic() - started)}

    def dump(self, generation, postgres, snapshot):
        self.progress('Dumping the database')
        facts = {
            'generation': generation.name,
            'postgres-id': postgres['Id'],
            'image': postgres['Image'],
            'image-reference': postgres['Config']['Image'],
            'role': self.role,
            'database': self.database,
            'volumes.list': '\n'.join(self.s.volumes),
        }
        for file, text in facts.items():
            (generation / file).write_text(text + '\n')
        with open(generation / 'database.pgc', 'wb') as output:
            run('docker', 'exec', self.s.postgres, 'pg_dump', '-U', self.role, '-d', self.database,
                '-Fc', f'--snapshot={snapshot}', stdout=output)
        at = f"BEGIN ISOLATION LEVEL REPEATABLE READ; SET TRANSACTION SNAPSHOT '{snapshot}';\n"

        def query(source):
            return self.psql(at + (HERE / source).read_text() + '\nCOMMIT;')

        (generation / 'counts').write_text(query('counts.sql'))
        (generation / 'external-files.tsv').write_text(query('external.sql'))
        referenced = query('attachments.sql')
        if not (generation / 'counts').stat().st_size:
            raise Failure('The database has no application tables', True)
        # Which versions to install before a restore.
        lines = []
        for container in docker('ps', '-a', '--filter', f'label=com.docker.compose.project={self.s.project}',
                                '--format', '{{.Names}}').split():
            details = self.container(container)
            lines.append('\t'.join((details['Config']['Labels'].get('com.docker.compose.service', ''),
                                    details['Config']['Image'], details['Image'])))
        (generation / 'images.tsv').write_text('\n'.join(sorted(lines)) + '\n')
        suspended = self.s.top / 'suspended-accounts.txt'
        if suspended.is_file():
            shutil.copyfile(suspended, generation / suspended.name)
        return referenced

    def describe(self, generation, files, packed, referenced):
        """Which attachment of this day is in which pack."""
        rows = []
        for key, info in sorted(files.items()):
            entry = self.known(key, info, packed)
            if not entry:
                raise Failure(f'{key[1]} changed while it was being sent. Run the backup again.',
                              'An attachment changed while it was being sent')
            rows.append((key[0], quote(key[1]), str(entry['size']), str(entry['mtime_ns']),
                         str(info.uid), str(info.gid), str(info.mode),
                         entry['sha256'], entry['pack']))
        head = ('volume', 'path', 'bytes', 'mtime_ns', 'uid', 'gid', 'mode', 'sha256', 'pack')
        write_atomic(generation / 'attachments.tsv', '\n'.join('\t'.join(r) for r in [head, *rows]) + '\n')
        (generation / 'packs.txt').write_text(''.join(p + '\n' for p in sorted({r[8] for r in rows})))
        owners = self.helper('owners')['owners']
        (generation / 'volumes.tsv').write_text(''.join('\t'.join(map(str, o)) + '\n' for o in owners))
        paths = {path for _, path in files}
        wanted = [line for line in referenced.splitlines() if line]
        missing = [path for path in wanted if path not in paths]
        (generation / 'missing-attachments.txt').write_text(
            ''.join(path + '\n' for path in missing), encoding='utf-8', errors='surrogateescape')
        if missing:
            self.warn(f'{len(missing)} of {len(wanted)} attachments in the database are not on the disk. '
                      'They are listed in missing-attachments.txt; an earlier day may have them.')
        if self.odd:
            self.warn(f'{self.odd} entries that are neither files nor folders were left out')
        external = (generation / 'external-files.tsv').read_text().count('\n')
        if external:
            self.warn(f'{external} attachments are in external storages and are not in this backup')
        return rows

    def publish(self, generation, name, rows):
        self.progress('Sending the database')
        target = self.remote(f'days/{name}')
        self.rclone('copy', '--exclude', '/COMPLETE', generation, target)
        self.rclone('check', '--exclude', '/COMPLETE', generation, target)
        # Look at the remote once more: every pack this day needs, by size and MD5.
        listed = {i['Name']: i for i in self.listing('packs', '--hash', '--hash-type', 'md5')}
        counted = 0
        needed = set((generation / 'packs.txt').read_text().split())
        for pack in needed:
            index, item = self.packs[pack], listed.get(pack + '.tar')
            if not item or item['Size'] != index['size'] or item['Hashes'].get('md5') != index['md5'] \
                    or pack + '.json' not in listed:
                raise Failure(f'Pack {pack} is missing or damaged on the remote', True)
        for row in rows:
            counted += row[8] in needed
        if counted != len(rows):
            raise Failure('Not every attachment is in a pack', True)
        self.rclone('copyto', generation / 'COMPLETE', self.remote(f'days/{name}/COMPLETE'))
        os.replace(generation, self.generations / name)
        latest = self.work / 'LATEST.txt'
        latest.write_text(f'{name}\n{time.strftime("%Y-%m-%dT%H:%M:%S%z")}\n{len(rows)} attachments\n')
        self.rclone('copyto', latest, self.remote('LATEST.txt'))
        say(f'Verified on the remote: {len(rows)} attachments in {len(needed)} packs, and the database')

    def remote_generations(self):
        complete, partial = set(), set()
        for item in self.listing('days', '-R'):
            name, _, file = item['Path'].partition('/')
            if GENERATION.fullmatch(name):
                partial.add(name)
                if file == 'COMPLETE':
                    complete.add(name)
        return complete, partial - complete

    def prune(self):
        """Runs only after a complete day is on the remote."""
        self.progress('Removing days beyond the retention')
        complete, partial = self.remote_generations()
        keep = kept(complete, *self.s.keep)
        for name in sorted(partial | (complete - keep)):
            if name in complete:
                self.rclone('deletefile', self.remote(f'days/{name}/COMPLETE'))
            self.rclone('purge', self.remote(f'days/{name}'))
            say(f'Removed {name}')
        references = self.root / 'references'
        self.rclone('sync', '--include', '/*/packs.txt', '--include', '/*/COMPLETE',
                    self.remote('days'), references)
        used = set()
        for name in keep:
            expected = json.loads((references / name / 'COMPLETE').read_text())['packs.txt']
            if sha256_of(references / name / 'packs.txt') != expected:
                raise Failure(f'packs.txt of {name} is damaged. No pack was removed.', True)
            used.update((references / name / 'packs.txt').read_text().split())
        for pack in sorted(self.bad_packs & used):
            days = [n for n in sorted(keep) if pack in (references / n / 'packs.txt').read_text().split()]
            self.warn(f'Pack {pack} is missing or damaged on the remote. What is still on the server was sent '
                      f'again. Affected days: {", ".join(days)}. Look in the trash of the remote.')
        names = {Path(i['Name']).stem for i in self.listing('packs')}
        for pack in sorted(names - used):
            # The index goes first, so that a pack without one is always a leftover.
            for suffix in ('.json', '.tar'):
                self.rclone('deletefile', self.remote(f'packs/{pack}{suffix}'), ok=(0, 3, 4))
            (self.indexes / (pack + '.json')).unlink(missing_ok=True)
            say(f'Removed pack {pack}: no kept day needs it')
        # restore-test.sh holds this lock while it reads a generation.
        if not (self.root / '.lock').exists():
            for old in sorted(p for p in self.generations.iterdir()
                              if GENERATION.fullmatch(p.name))[:-self.s.keep_local]:
                shutil.rmtree(old)
        return sorted(keep)

    def record(self, outcome):
        line = {'finished': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'epoch': int(time.time()),
                **outcome, 'warnings': self.warnings}
        with open(self.root / 'history.jsonl', 'a') as history:
            history.write(json.dumps(line) + '\n')
        (self.root / 'progress').unlink(missing_ok=True)
        if self.s.status_dir:
            try:
                self.write_status()
            except (OSError, ValueError, KeyError) as error:
                # The backup itself is fine. The screen calls its record too old in time.
                say(f'ATTENTION: The record for the server could not be written: {error}')

    def history(self):
        history = self.root / 'history.jsonl'
        return [json.loads(line) for line in history.read_text().splitlines()] if history.is_file() else []

    def write_status(self):
        """The part of the history that the server shows, in a folder of its own.

        Everyone on this host may read it. BACKUP_DIR stays closed: it holds
        databases. Each value is chosen here, so nothing else gets out.
        """
        def brief(text):
            # Plain and short, so that the file stays far below what the server accepts.
            return text.encode('ascii', 'replace').decode()[:STATUS_TEXT]

        history = self.history()
        runs = []
        for run in history[-STATUS_RUNS:]:
            shown = {'finished': run['epoch'], 'result': run['result'],
                     'warnings': [brief(warning) for warning in run['warnings'][:STATUS_WARNINGS]]}
            if run['result'] == 'success':
                for name in ('generation', 'attachments', 'sent_files', 'sent_bytes', 'paused_seconds', 'seconds'):
                    shown[name] = run[name]
            else:
                shown['error'] = brief(run.get('shared') or 'Stopped by an error')
            runs.append(shown)
        good = [run for run in history if run['result'] == 'success']
        folder = self.s.status_dir
        folder.mkdir(mode=0o755, parents=True, exist_ok=True)
        folder.chmod(0o755)
        part = folder / 'status.json.part'
        part.write_text(json.dumps({
            'version': 1,
            'max_age_seconds': self.s.max_age,
            'last_success': good[-1]['epoch'] if good else None,
            'days': good[-1].get('days') if good else [],
            'runs': runs,
        }))
        part.chmod(0o644)
        os.replace(part, folder / 'status.json')

    def status(self):
        """Exit code 0 only if the last run succeeded and is recent."""
        runs = self.history()
        good = [r for r in runs if r['result'] == 'success']
        problem = False
        if good:
            last = good[-1]
            age = time.time() - last['epoch']
            problem = age > self.s.max_age
            say(f'Last complete backup: {last["generation"]} ({age / 3600:.1f} hours ago, '
                f'{last["attachments"]} attachments, sent {size_text(last["sent_bytes"])} '
                f'in {last["seconds"]} s, server paused {last["paused_seconds"]} s)')
            for warning in last['warnings']:
                say('ATTENTION: ' + warning)
            if problem:
                say(f'TOO OLD: more than {self.s.max_age // 3600} hours')
        else:
            problem = True
            say('There is no complete backup yet')
        if runs and runs[-1]['result'] != 'success':
            problem = True
            say(f'The last run failed at {runs[-1]["finished"]}: {runs[-1]["error"]}')
        progress = self.root / 'progress'
        if progress.is_file():
            with open(self.root / 'run.lock') as handle:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    say('Running now: ' + progress.read_text().strip())
        return int(problem)

    # --- restore ---------------------------------------------------------------

    def list(self):
        complete, _ = self.remote_generations()
        for name in sorted(complete):
            say(name)
        if not complete:
            raise Failure(f'No complete backup in {self.remote()}')

    # A restore goes on after any interruption, so each step leaves proof of how far
    # it came. The database is filled under a name of its own. A comment on it says
    # which day it is for, and whether it was compared with the backup. The comment
    # stays when the database gets its real name, and goes when all is done. Without
    # that proof, what is there is somebody's data and nothing is changed.
    UNFINISHED = 'tsuzunowa_restore_in_progress'
    MARK = re.compile(r'tsuzunowa-backup restore (started|verified) (\d{4}-\d{2}-\d{2}_\d{6})')

    def mark(self, database, state):
        text = f"'tsuzunowa-backup restore {state}'" if state else 'NULL'
        self.psql(f'COMMENT ON DATABASE {self.identifier(database)} IS {text};', 'postgres')

    @staticmethod
    def identifier(name):
        return '"' + name.replace('"', '""') + '"'

    def databases(self):
        """Name and comment of every database."""
        rows = self.psql("SELECT json_build_array(datname, shobj_description(oid, 'pg_database')) "
                         'FROM pg_database;', 'postgres')
        return {name: comment or '' for name, comment in map(json.loads, rows.splitlines())}

    def holds_tables(self, database):
        return int(self.psql('SELECT count(*) FROM pg_tables '
                             "WHERE schemaname NOT IN ('pg_catalog','information_schema')", database)) > 0

    def unfinished_restore(self):
        """How far an earlier attempt came, and for which day.

        started: the attachments or the database are incomplete.
        verified: the database is complete, under the temporary name.
        renamed: the database has its real name. Only the last steps are missing.
        """
        found = self.databases()
        present = self.database in found
        if present:
            mark = self.MARK.fullmatch(found[self.database])
            if mark and mark[1] == 'verified':
                return 'renamed', mark[2]
            if self.holds_tables(self.database):
                raise Failure('The database here already holds data. Restore only into a new, empty installation.')
        if self.UNFINISHED in found:
            mark = self.MARK.fullmatch(found[self.UNFINISHED])
            if mark and (present or mark[1] == 'verified'):
                return mark[1], mark[2]
            if not mark and not present:
                # It counts only if it turns out to equal the backup.
                return 'verified', None
            if not mark and self.holds_tables(self.UNFINISHED):
                raise Failure(f'The database {self.UNFINISHED} holds data, and nothing tells that an earlier '
                              'restore made it. Look at it, and rename or remove it.')
        if not present:
            raise Failure(f'There is no database {self.database}. Restore only into a new, empty installation.')
        return None, None

    def restore(self, name):
        complete, _ = self.remote_generations()
        if not complete:
            raise Failure(f'No complete backup in {self.remote()}')
        if name and name not in complete:
            raise Failure(f'{name} is not a complete backup. Use "list" to see them.')
        # Everything that could stand in the way is checked before a byte is written.
        postgres = self.check_containers()
        for writer in self.s.writers:
            if self.container(writer)['State']['Running']:
                raise Failure(f'{writer} is running. A restore needs a server that was not started yet.')
        self.helper = Helper(self.s, self.work, writable=True)
        if not postgres['State']['Running']:
            docker('start', self.s.postgres)
        self.wait_for_postgres()
        stage, unfinished = self.unfinished_restore()
        interrupted = stage == 'started'
        if stage and unfinished and name and name != unfinished:
            if stage == 'renamed' or self.database not in self.databases():
                raise Failure(f'The restore of {unfinished} is almost done. Finish it first: restore {unfinished}')
            stage = None
        name = name or unfinished or max(complete)
        if name not in complete:
            raise Failure(f'The restore of {name} was interrupted, and that day is no longer on the remote. '
                          'Name another day.')
        say(f'Going on with the restore of {name}' if stage else f'Restoring {name}')
        generation = self.generations / name
        self.rclone('copy', self.remote(f'days/{name}'), generation)
        run(sys.executable, HERE / 'files.py', 'verify', generation)
        if (generation / 'volumes.list').read_text().split() != self.s.volumes:
            raise Failure(f'The backup holds the volumes {(generation / "volumes.list").read_text().split()}. '
                          'Set BACKUP_VOLUMES to them.')
        # The last thing that has to be fetched, so it is here before anything changes.
        newest = self.work / 'newest'
        self.rclone('copy', '--include', '/suspended-accounts.txt', self.remote(f'days/{max(complete)}'), newest)
        if stage in ('verified', 'renamed'):
            database = self.database if stage == 'renamed' else self.UNFINISHED
            if not self.matches(generation, database):
                raise Failure(f'The database {database} already holds data that differs from {name}. '
                              'Nothing was changed.')
        else:
            # Before the mark, which makes the next attempt trust what is there.
            self.check_files(generation, interrupted)
            self.begin_database(name)
        self.restore_files(generation, interrupted)
        if stage not in ('verified', 'renamed'):
            self.fill_database(generation, name)
        if stage != 'renamed':
            self.switch_database(name)
        self.place_suspended(newest / 'suspended-accounts.txt')
        self.mark(self.database, None)
        say(f'Restored {name}: the database and every attachment match the backup.')

    def place_suspended(self, saved):
        """A list that is here already stays: it can be newer than the one in the backup.

        They are not merged. That would suspend people again who were resumed.
        """
        if not saved.is_file():
            return
        target = self.s.top / saved.name
        other = target.with_name('suspended-accounts.from-backup.txt')
        here = target.stat() if target.exists() else None
        differs = here and target.read_bytes() != saved.read_bytes()
        if differs or not here:
            # Private until it has the owner and the mode of the list that is here.
            part = target.with_name(target.name + '.part')
            part.unlink(missing_ok=True)
            shutil.copyfile(saved, part)
            if here:
                os.chown(part, here.st_uid, here.st_gid)
                os.chmod(part, here.st_mode & 0o777)
            os.replace(part, other if differs else target)
        if differs:
            say(f'ATTENTION: There are two lists of suspended accounts. {target} was here already and was kept. '
                f'The one from the backup is {other}. Compare them, and bring the first one up to date.')
        say(f'Before the server starts, apply {target}. See DAILY.md.')

    def wait_for_postgres(self):
        for _ in range(90):
            ready = run('docker', 'exec', self.s.postgres, 'sh', '-c',
                        'test "$(head -n 1 "$PGDATA/postmaster.pid")" = 1 && '
                        'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"', ok=None)
            if ready.returncode == 0:
                return
            time.sleep(1)
        raise Failure(f'{self.s.postgres} did not become ready')

    def check_files(self, generation, interrupted):
        """What the volumes should hold and what they do. Refuses files of someone else."""
        lines = (generation / 'attachments.tsv').read_text(encoding='utf-8', errors='surrogateescape')
        wanted = {}
        for line in lines.split('\n')[1:]:
            if line:
                volume, path, size, mtime, uid, gid, mode, sha, pack = line.split('\t')
                wanted[volume, unquote(path)] = (int(size), int(mtime), int(uid), int(gid), int(mode), sha, pack)
        present = self.scan_all()
        foreign = set(present) - set(wanted)
        if foreign:
            raise Failure(f'The volume already holds {len(foreign)} other files, such as {min(foreign)[1]}. '
                          'Restore only into a new, empty installation.')
        # Only an interrupted restore leaves a file half written.
        other = [key for key, info in present.items() if (info.size, info.mtime_ns) != wanted[key][:2]]
        if other and not interrupted:
            raise Failure(f'The volume already holds {len(other)} files that differ from the backup, such as '
                          f'{min(other)[1]}. Restore only into a new, empty installation.')
        return wanted, present

    def restore_files(self, generation, interrupted):
        wanted, present = self.check_files(generation, interrupted)
        # A file gets its time last, so size and time mean that it is complete.
        by_pack = {}
        for key, row in wanted.items():
            info = present.get(key)
            if not info or (info.size, info.mtime_ns) != row[:2]:
                by_pack.setdefault(row[6], []).append([*key, *row[:6]])
        packs = {i['Name']: i['Size'] for i in self.listing('packs')}
        state = self.helper('owners')
        absent = [p for p in by_pack if p + '.tar' not in packs]
        if absent:
            raise Failure(f'The remote lacks the packs {", ".join(absent)}. Look in its trash, '
                          'or choose another day.')
        left = sum(row[2] for rows in by_pack.values() for row in rows)
        needed = left + max((packs[p + '.tar'] for p in by_pack), default=0) + self.s.min_free
        free = min(shutil.disk_usage(self.root).free, state['free'])
        if by_pack and free < needed:
            raise Failure(f'Not enough disk space: {size_text(free)} free, {size_text(needed)} needed')
        owners = [line.split('\t') for line in (generation / 'volumes.tsv').read_text().splitlines()]
        self.helper('own', owners=[[volume, *map(int, numbers)] for volume, *numbers in owners])
        for number, (pack, rows) in enumerate(sorted(by_pack.items()), 1):
            self.progress(f'Attachments: pack {number} of {len(by_pack)}, {size_text(left)} left')
            self.rclone('copyto', self.remote(f'packs/{pack}.tar'), self.work / 'pack.tar')
            self.helper.write('wanted.json', rows)
            try:
                self.helper('extract', **{'from': 'wanted.json', 'tar': 'pack.tar'})
            except Failure as error:
                raise Failure(f'Pack {pack} cannot be used. {error}') from None
            (self.work / 'pack.tar').unlink()
            left -= sum(row[2] for row in rows)
        present = self.scan_all()
        if {k: (i.size, i.mtime_ns) for k, i in present.items()} != {k: r[:2] for k, r in wanted.items()}:
            raise Failure('The restored attachments differ from the list')
        say(f'{len(wanted)} attachments are in place')

    def matches(self, generation, database):
        return self.psql((HERE / 'counts.sql').read_text(), database) == (generation / 'counts').read_text()

    def begin_database(self, name):
        """A database that says what it is for, before the first attachment arrives."""
        if self.UNFINISHED not in self.databases():
            self.psql(f'CREATE DATABASE {self.UNFINISHED};', 'postgres')
        self.mark(self.UNFINISHED, f'started {name}')

    def fill_database(self, generation, name):
        self.progress('Restoring the database')
        # It is this command's own, see begin_database. Every attachment is complete by
        # now, so nothing depends on the mark while it is gone. FORCE ends a pg_restore
        # that an interrupted attempt left at work.
        self.psql(f'DROP DATABASE {self.UNFINISHED} WITH (FORCE);', 'postgres')
        self.begin_database(name)
        with open(generation / 'database.pgc', 'rb') as dump:
            run('docker', 'exec', '-i', self.s.postgres, 'pg_restore', '--exit-on-error', '--no-owner',
                '--no-acl', '-U', self.role, '-d', self.UNFINISHED, stdin=dump)
        if not self.matches(generation, self.UNFINISHED):
            raise Failure('The restored tables have other row counts than the backup')

    def switch_database(self, name):
        self.mark(self.UNFINISHED, f'verified {name}')
        quoted = self.identifier(self.database)
        if self.database in self.databases():
            if self.holds_tables(self.database):
                raise Failure('The database here already holds data. It was not replaced.')
            self.psql(f'DROP DATABASE {quoted};', 'postgres')
        self.psql(f'ALTER DATABASE {self.UNFINISHED} RENAME TO {quoted};', 'postgres')


def main():
    usage = 'usage: tsuzunowa-backup run | status | list | restore [DAY] | resume'
    command, *args = sys.argv[1:] or ['']
    if command not in ('run', 'status', 'list', 'restore', 'resume') or len(args) > (command == 'restore'):
        raise Failure(usage)
    for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(number, lambda *_: sys.exit('Stopped. Start it again to go on.'))
    backup = Backup(Settings())
    if command == 'status':
        return backup.status()
    if command == 'list':
        return backup.list()
    if command == 'resume':
        return backup.resume()
    with backup.lock():
        if command == 'restore':
            return backup.restore(*args or [None])
        try:
            outcome = backup.run()
        except BaseException as error:
            shared = 'Stopped before it was done' if isinstance(error, SystemExit) else getattr(error, 'shared', None)
            backup.record({'result': 'failure', 'error': str(error) or type(error).__name__, 'shared': shared})
            raise
        backup.record({'result': 'success', **outcome})
        say(f'Completed {outcome["generation"]} in {outcome["seconds"]} seconds')


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Failure as error:
        sys.exit(f'FAILED: {error}')
