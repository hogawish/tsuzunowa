import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { commit, withCheckpoint } from './checkpoint';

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

/** The id of a process that has run and exited, so nothing holds it. */
const departed = async () => {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.once('exit', resolve));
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
