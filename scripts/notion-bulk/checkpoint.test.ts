import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  commit,
  meta,
  putMeta,
  requireVerifiedZipChecks,
  withCheckpoint,
} from './checkpoint';

const temporaryCheckpoint = async (t: {
  after: (f: () => Promise<void>) => void;
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsuzunowa-checkpoint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

test('the checkpoint uses durable WAL commits for plan and upload identities', async (t) => {
  await withCheckpoint(await temporaryCheckpoint(t), async (db) => {
    const journal = db.prepare('PRAGMA journal_mode').get() as {
      journal_mode: string;
    };
    assert.equal(journal.journal_mode, 'wal');
    const sync = db.prepare('PRAGMA synchronous').get() as {
      synchronous: number;
    };
    assert.equal(sync.synchronous, 2);
  });
});

test('opening an existing version-four checkpoint retains its plan and pending work', async (t) => {
  const directory = await temporaryCheckpoint(t);
  await withCheckpoint(directory, async (db) => {
    putMeta(db, 'binding', {
      sha256: 'original',
      selection: { zip: 'legacy.zip' },
    });
    db.prepare(
      'INSERT INTO nodes (id,path,parent_id,attrs,created) VALUES (?,?,?,?,?)'
    ).run('old', 'Old.html', 'parent', '{}', 1);
    db.exec('DROP TABLE zip_source_entries; PRAGMA user_version=4;');
  });
  await withCheckpoint(directory, async (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5);
    assert.equal(
      db.prepare('SELECT created FROM nodes WHERE id=?').get('old')!.created,
      1
    );
    assert.deepEqual(meta(db, 'binding'), {
      sha256: 'original',
      selection: { zip: 'legacy.zip' },
    });
    assert.equal(
      db.prepare('SELECT count(*) n FROM zip_source_entries').get()!.n,
      0
    );
  });
});

test('asking for the next unsent work does not read what was sent', async (t) => {
  await withCheckpoint(await temporaryCheckpoint(t), async (db) => {
    const plans = (query: string) =>
      (db.prepare('EXPLAIN QUERY PLAN ' + query).all() as { detail: string }[])
        .map((step) => step.detail)
        .join(' | ');

    const nodes = plans(
      'SELECT id,path,parent_id,attrs FROM nodes WHERE created=0 ORDER BY rowid LIMIT 5'
    );
    assert.match(nodes, /USING INDEX pending_nodes/);
    assert.doesNotMatch(nodes, /SCAN nodes/);

    const files = plans(
      'SELECT * FROM files WHERE hash IS NULL ORDER BY rowid LIMIT 1'
    );
    assert.match(files, /USING INDEX pending_files/);
    assert.doesNotMatch(files, /SCAN files/);

    // The index must not cost the caller a sort: apply resumes in rowid
    // order, and a temporary b-tree would read the whole table to build it.
    assert.doesNotMatch(nodes + files, /TEMP B-TREE/);
  });
});

test('a batch that throws leaves the checkpoint as it was', async (t) => {
  await withCheckpoint(await temporaryCheckpoint(t), async (db) => {
    const insert = db.prepare(
      'INSERT INTO nodes (id,path,parent_id,attrs) VALUES (?,?,?,?)'
    );
    for (const id of ['one', 'two']) insert.run(id, id, 'parent', '{}');
    const mark = db.prepare('UPDATE nodes SET created=1 WHERE id=?');

    assert.throws(
      () =>
        commit(db, () => {
          mark.run('one');
          throw new Error('the server refused the rest');
        }),
      /the server refused the rest/
    );

    const sent = db
      .prepare('SELECT count(*) sent FROM nodes WHERE created=1')
      .get() as { sent: number };
    assert.equal(sent.sent, 0);

    // And the connection is usable afterwards, not stuck in a transaction.
    commit(db, () => mark.run('two'));
    const after = db
      .prepare('SELECT count(*) sent FROM nodes WHERE created=1')
      .get() as { sent: number };
    assert.equal(after.sent, 1);
  });
});

test('a plan that reused recorded ZIP checks says so, however it is read', async (t) => {
  await withCheckpoint(await temporaryCheckpoint(t), async (db) => {
    requireVerifiedZipChecks(db);
    putMeta(db, 'unverifiedZipPlan', true);
    assert.throws(
      () => requireVerifiedZipChecks(db),
      /source hash: unknown, wrapped parts: unknown/
    );
    db.exec("DELETE FROM meta WHERE name='unverifiedZipPlan'");
    putMeta(db, 'unverifiedChecks', {
      format: 1,
      sourceHash: 0,
      parts: 4,
    });
    assert.throws(
      () => requireVerifiedZipChecks(db),
      /source hash: 0, wrapped parts: 4/
    );
    // A run stopped between the plan starting and its counts being known
    // records no number, and is refused just the same.
    putMeta(db, 'unverifiedChecks', {
      format: 1,
      sourceHash: null,
      parts: null,
    });
    assert.throws(
      () => requireVerifiedZipChecks(db),
      /source hash: unknown, wrapped parts: unknown/
    );
  });
});

/** The id of a process that has run and exited, so nothing holds it. */
const departed = async () => {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  assert.ok(child.pid, 'the fixture process should have an id');
  return child.pid;
};

test('a lock left by a run that is gone does not hold the next one up', async (t) => {
  const directory = await temporaryCheckpoint(t);
  await writeFile(join(directory, 'migration.lock'), String(await departed()));
  // Stopping a transfer used to mean clearing this file by hand before the
  // next one could start, which is a person woken up for nothing.
  await withCheckpoint(directory, async (db) => {
    assert.ok(db.prepare('PRAGMA user_version').get());
  });
});

test('a lock a running process holds is respected', async (t) => {
  const directory = await temporaryCheckpoint(t);
  await writeFile(join(directory, 'migration.lock'), String(process.pid));
  await assert.rejects(
    withCheckpoint(directory, async () => {}),
    (error: Error) => error.message.includes('still running')
  );
});

test('a lock that names no process is left for a person to judge', async (t) => {
  const directory = await temporaryCheckpoint(t);
  // An interrupted run can leave the file created but empty. Nothing here
  // can tell that apart from a run that started a moment ago.
  await writeFile(join(directory, 'migration.lock'), '');
  await assert.rejects(
    withCheckpoint(directory, async () => {}),
    (error: Error) => error.message.includes('does not say by which process')
  );
});

test('malformed or out-of-range process IDs never clear the lock', async (t) => {
  const directory = await temporaryCheckpoint(t);
  const path = join(directory, 'migration.lock');
  for (const pid of ['1e9', '0x1', '2147483648', '0', '-1']) {
    await writeFile(path, pid);
    await assert.rejects(
      withCheckpoint(directory, async () => assert.fail('unexpected claim')),
      /does not say by which process/
    );
    assert.equal(await readFile(path, 'utf8'), pid);
  }
});

test('a failed process probe other than ESRCH cannot clear a lock', async (t) => {
  const directory = await temporaryCheckpoint(t);
  const path = join(directory, 'migration.lock');
  const pid = process.pid.toString();
  await writeFile(path, pid);
  let code = 'EPERM';
  t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('probe failed'), { code });
  });
  for (const [failure, message] of [
    ['EPERM', /still running/],
    ['EINVAL', /Could not check whether process/],
  ] as const) {
    code = failure;
    await assert.rejects(
      withCheckpoint(directory, async () => assert.fail('unexpected claim')),
      message
    );
    assert.equal(await readFile(path, 'utf8'), pid);
  }
});

test(
  'a paused stale-lock recovery excludes a concurrent recovery',
  { timeout: 15000 },
  async (t) => {
    const directory = await temporaryCheckpoint(t);
    const path = join(directory, 'migration.lock');
    await writeFile(path, String(await departed()));

    const unlink = fs.unlink;
    let paused!: () => void;
    let resume!: () => void;
    const beforeRemoval = new Promise<void>((resolve) => (paused = resolve));
    const allowRemoval = new Promise<void>((resolve) => (resume = resolve));
    let pausedOnce = false;
    t.mock.method(fs, 'unlink', async (file: Parameters<typeof unlink>[0]) => {
      if (file === path && !pausedOnce) {
        pausedOnce = true;
        paused();
        await allowRemoval;
      }
      return unlink(file);
    });
    syncBuiltinESMExports();

    let entered = 0;
    const first = withCheckpoint(directory, async () => {
      entered++;
    });
    try {
      await Promise.race([
        beforeRemoval,
        first.then(() => assert.fail('first recovery did not pause')),
      ]);
      await assert.rejects(
        withCheckpoint(directory, async () => {
          entered++;
        }),
        /locked by another migration process/
      );
      assert.equal(entered, 0);
    } finally {
      resume();
      try {
        await first;
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    }
    assert.equal(entered, 1);
  }
);

type WorkerMessage = {
  type: 'ready' | 'acquired' | 'rejected' | 'finished';
  message?: string;
};

// These processes use the actual SQLite guard and PID-file recovery. The
// parent starts them together and holds the winner until the loser rejects.
const workerScript = `
import { putMeta, withCheckpoint } from ${JSON.stringify(new URL('./checkpoint.ts', import.meta.url).href)};
process.send({ type: 'ready' });
await new Promise(resolve => process.once('message', resolve));
try {
  await withCheckpoint(process.argv[1], async db => {
    putMeta(db, 'worker', process.pid);
    process.send({ type: 'acquired' });
    await new Promise(resolve => process.once('message', resolve));
  });
  process.send({ type: 'finished' });
} catch (error) {
  process.send({ type: 'rejected', message: error.message });
} finally {
  process.disconnect();
}
`;

function nextMessage(child: ChildProcess): Promise<WorkerMessage> {
  return Promise.race([
    once(child, 'message').then(([message]) => message as WorkerMessage),
    once(child, 'exit').then(([code]) => {
      throw new Error('Checkpoint fixture exited before reporting: ' + code);
    }),
  ]);
}

function startWorker(
  t: { after: (f: () => Promise<void>) => void },
  directory: string
) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', workerScript, directory],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }
  );
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  return { child, exited, ready: nextMessage(child) };
}

test(
  'two processes resuming a stale checkpoint have exactly one winner',
  { timeout: 15000 },
  async (t) => {
    const directory = await temporaryCheckpoint(t);
    const path = join(directory, 'migration.lock');
    await writeFile(path, String(await departed()));
    const workers = [startWorker(t, directory), startWorker(t, directory)];
    assert.deepEqual(await Promise.all(workers.map((worker) => worker.ready)), [
      { type: 'ready' },
      { type: 'ready' },
    ]);

    const results = workers.map((worker) => nextMessage(worker.child));
    for (const worker of workers) worker.child.send('start');
    const outcomes = await Promise.all(results);
    assert.deepEqual(outcomes.map((outcome) => outcome.type).sort(), [
      'acquired',
      'rejected',
    ]);
    assert.match(
      outcomes.find((outcome) => outcome.type === 'rejected')!.message!,
      /locked by another migration process/
    );
    const winner =
      workers[outcomes.findIndex((outcome) => outcome.type === 'acquired')]!;
    assert.equal(
      (await readFile(path, 'utf8')).trim(),
      String(winner.child.pid)
    );
    const finished = nextMessage(winner.child);
    winner.child.send('release');
    assert.deepEqual(await finished, { type: 'finished' });
    await Promise.all(workers.map((worker) => worker.exited));
    await withCheckpoint(directory, async (db) => {
      assert.equal(meta(db, 'worker'), winner.child.pid);
    });
  }
);

test(
  'a terminated worker releases the guard and its saved checkpoint resumes',
  { timeout: 15000 },
  async (t) => {
    const directory = await temporaryCheckpoint(t);
    const worker = startWorker(t, directory);
    assert.deepEqual(await worker.ready, { type: 'ready' });
    const acquired = nextMessage(worker.child);
    worker.child.send('start');
    assert.deepEqual(await acquired, { type: 'acquired' });

    worker.child.kill('SIGKILL');
    await worker.exited;
    assert.equal(
      (await readFile(join(directory, 'migration.lock'), 'utf8')).trim(),
      String(worker.child.pid)
    );
    await withCheckpoint(directory, async (db) => {
      assert.equal(meta(db, 'worker'), worker.child.pid);
    });
  }
);
