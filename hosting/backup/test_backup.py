"""Synthetic Docker integration test; creates only uniquely named, owned resources.
Run from repository root: python3 hosting/backup/test_backup.py
Requires a local Docker daemon and Python 3.11+; publishes no ports.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
PG_IMAGE = os.environ.get('BACKUP_TEST_PG_IMAGE', 'postgres:17-alpine')
HELPER = os.environ.get('BACKUP_HELPER_IMAGE', 'python:3.13-alpine')
project = 'backup-test-' + uuid.uuid4().hex[:12]
pg, writer = project + '-postgres', project + '-writer'
volumes = [project + '-a', project + '-b']
owned_containers, owned_volumes = [], []


def run(*args, input=None, env=None, ok=True):
    result = subprocess.run(args, input=input, text=True, capture_output=True, env=env)
    if ok and result.returncode:
        raise AssertionError(f'{args}: {result.stdout}\n{result.stderr}')
    return result


def docker(*args, **kwargs):
    return run('docker', *args, **kwargs)


def sql(command):
    return docker('exec', pg, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'synthetic', '-d', 'synthetic', '-c', command).stdout.strip()


def volume_write(volume, command):
    docker('run', '--rm', '--network', 'none', '--mount', f'type=volume,src={volume},dst=/data', HELPER, 'sh', '-ec', command)


scratch = Path(tempfile.mkdtemp(prefix='.backup-test-', dir=ROOT))
env = dict(os.environ, BACKUP_MODE='quiesced', BACKUP_DIR=str(scratch / 'backup'),
           BACKUP_PROJECT=project, BACKUP_POSTGRES=pg, BACKUP_WRITERS=writer,
           BACKUP_VOLUMES=' '.join(volumes), BACKUP_KEEP='2', BACKUP_HELPER_IMAGE=HELPER)
dest = scratch / 'backup'


def backup(success=True, **overrides):
    result = run('sh', str(HERE / 'backup.sh'), env=dict(env, **overrides), ok=success)
    if not success:
        assert result.returncode != 0, result.stdout
    return result


def generation():
    return dest / 'generations' / (dest / 'LAST_SUCCESS').read_text().strip()


def restore(path, success=True):
    result = run('sh', str(HERE / 'restore-test.sh'), str(path), env=env, ok=success)
    assert (result.returncode == 0) == success, result.stdout + result.stderr


try:
    run('python3', str(HERE / 'test_files.py'))
    for block in re.findall(r'```sh\n(.*?)```', (HERE / 'README.md').read_text(), re.S):
        run('sh', '-n', input=block)
    for image in [PG_IMAGE, HELPER]:
        docker('pull', image)
    for volume in volumes:
        docker('volume', 'create', '--label', f'com.docker.compose.project={project}', volume)
        owned_volumes.append(volume)
    data = docker('volume', 'create').stdout.strip()
    owned_volumes.append(data)
    docker('run', '-d', '--name', pg, '--network', 'none',
           '--label', f'com.docker.compose.project={project}', '--label', 'com.docker.compose.service=postgres',
           '-e', 'POSTGRES_USER=synthetic', '-e', 'POSTGRES_DB=synthetic', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
           '--mount', f'type=volume,src={data},dst=/var/lib/postgresql/data', PG_IMAGE)
    owned_containers.append(pg)
    docker('create', '--name', writer, '--label', f'com.docker.compose.project={project}',
           '--mount', f'type=volume,src={volumes[0]},dst=/a',
           '--mount', f'type=volume,src={volumes[1]},dst=/b', HELPER, 'sleep', '3600')
    owned_containers.append(writer)
    for _ in range(90):
        if docker('exec', pg, 'sh', '-ec', 'test "$(head -n 1 "$PGDATA/postmaster.pid")" = 1; pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"', ok=False).returncode == 0:
            break
        time.sleep(1)
    sql("CREATE TABLE records(id int PRIMARY KEY, attachment text); INSERT INTO records VALUES (1, 'original'); CREATE TABLE empty_table(id int)")
    volume_write(volumes[0], "printf original > /data/file; touch -t 202001010000 /data/file; printf stable > /data/stable; mkdir /data/empty")
    volume_write(volumes[1], "printf second > /data/file")
    backup()
    first = generation()
    restore(first)
    assert (first / 'volumes' / volumes[0] / 'file').read_text() == 'original'
    first_dump = hashlib.sha256((first / 'database.pgc').read_bytes()).hexdigest()
    # Actually restore records and files to independent synthetic targets.
    sql('CREATE DATABASE verification')
    with (first / 'database.pgc').open('rb') as dump:
        result = subprocess.run(['docker', 'exec', '-i', pg, 'pg_restore', '--exit-on-error',
                                 '-U', 'synthetic', '-d', 'verification'], stdin=dump, capture_output=True)
        assert result.returncode == 0, result.stderr
    actual = docker('exec', pg, 'psql', '-XAt', '-U', 'synthetic', '-d', 'verification',
                    '-c', 'SELECT id, attachment FROM records').stdout.strip()
    assert actual == '1|original', actual
    restored_volume = docker('volume', 'create').stdout.strip()
    owned_volumes.append(restored_volume)
    docker('run', '--rm', '--network', 'none', '--mount', f'type=bind,src={first}/volumes/{volumes[0]},dst=/src,readonly',
           '--mount', f'type=volume,src={restored_volume},dst=/dst', HELPER, 'sh', '-ec', 'cp -a /src/. /dst/')
    actual_sha = docker('run', '--rm', '--network', 'none', '--mount', f'type=volume,src={restored_volume},dst=/data,readonly',
                        HELPER, 'sha256sum', '/data/file').stdout.split()[0]
    assert actual_sha == hashlib.sha256(b'original').hexdigest()
    def compare_restored(success=True):
        result = docker('run', '--rm', '--network', 'none',
                        '--mount', f'type=bind,src={first}/volumes/{volumes[0]},dst=/src,readonly',
                        '--mount', f'type=volume,src={restored_volume},dst=/dst,readonly',
                        '--mount', f'type=bind,src={HERE},dst=/scripts,readonly',
                        HELPER, 'python', '/scripts/files.py', 'compare', '/src', '/dst', ok=success)
        assert (result.returncode == 0) == success
    compare_restored()
    volume_write(restored_volume, 'printf corrupt > /data/file')
    compare_restored(False)
    sql('DROP DATABASE verification')
    # Live changes must not affect frozen restore verification.
    sql("UPDATE records SET attachment='modified'; INSERT INTO records VALUES (2, 'new')")
    assert (first / 'external-files.tsv').read_text() == ''
    sql("CREATE TABLE uploads(path text, size bigint, storage_id text, object_key text, stored_size bigint);"
        "INSERT INTO uploads VALUES ('here', 5, 'primary', NULL, NULL), ('was here', 6, 'archive', 'files/there', 7)")
    volume_write(volumes[0], "printf modified > /data/file; touch -t 202001010000 /data/file; rm /data/stable; printf new > /data/new")
    restore(first)
    completed = backup().stdout
    second = generation()
    assert (second / 'external-files.tsv').read_text() == 'archive\t7\tfiles/there\n'
    assert 'NOT INCLUDED: 1 attachments' in completed, completed
    assert first != second
    assert (first / 'volumes' / volumes[0] / 'file').read_text() == 'original'
    assert (second / 'volumes' / volumes[0] / 'file').read_text() == 'modified'
    assert not (second / 'volumes' / volumes[0] / 'stable').exists()
    assert os.stat(first / 'volumes' / volumes[1] / 'file').st_ino == os.stat(second / 'volumes' / volumes[1] / 'file').st_ino
    assert hashlib.sha256((first / 'database.pgc').read_bytes()).hexdigest() == first_dump
    restore(second)
    before = (dest / 'LAST_SUCCESS').read_bytes()
    completed = sorted((dest / 'generations').iterdir())
    # The second volume fails after the first has copied.
    volume_write(volumes[1], 'ln -s file /data/unsupported')
    backup(False)
    assert (dest / 'LAST_SUCCESS').read_bytes() == before
    assert sorted((dest / 'generations').iterdir()) == completed
    assert not list(dest.glob('.pending.*'))
    volume_write(volumes[1], 'rm /data/unsupported')
    missing = project + '-missing'
    backup(False, BACKUP_VOLUMES=missing)
    assert docker('volume', 'inspect', missing, ok=False).returncode != 0
    backup(False, BACKUP_KEEP='0')
    backup(False, BACKUP_PROJECT=project + '-wrong')
    docker('start', writer)
    backup(False)
    docker('stop', writer)
    assert (dest / 'LAST_SUCCESS').read_bytes() == before
    # Corruption is rejected before restore, then a sealed invalid dump exercises pg_restore failure.
    broken = scratch / 'broken'
    shutil.copytree(second, broken)
    (broken / 'database.pgc').write_bytes(b'not a PostgreSQL dump')
    restore(broken, False)
    def reseal(path):
        manifest = json.loads((path / 'COMPLETE').read_text())
        for name in manifest:
            if not name.endswith('/'):
                manifest[name] = hashlib.sha256((path / name).read_bytes()).hexdigest()
        (path / 'COMPLETE').write_text(json.dumps(manifest))
    reseal(broken)
    restore(broken, False)
    shutil.rmtree(broken)
    shutil.copytree(second, broken)
    (broken / 'counts').write_text('public.records\t999\n')
    reseal(broken)
    restore(broken, False)
    (broken / 'counts').write_text('')
    reseal(broken)
    restore(broken, False)
    (broken / 'COMPLETE').unlink()
    restore(broken, False)
    backup()  # Retry and retention remove only the oldest complete pair.
    assert len(list((dest / 'generations').iterdir())) == 2
    assert not first.exists() and second.exists()
    restore(generation())
    backup(BACKUP_KEEP='1')
    assert len(list((dest / 'generations').iterdir())) == 1
    restore(generation())
    print('PASS: fixed pairs, changed/deleted files, hardlink isolation, late copy failure, missing volume, running/wrong stack, corrupt dump, count mismatch/empty, retry and retention')
finally:
    for name in reversed(owned_containers):
        docker('rm', '-f', name, ok=False)
    for name in reversed(owned_volumes):
        docker('volume', 'rm', name, ok=False)
    shutil.rmtree(scratch)
