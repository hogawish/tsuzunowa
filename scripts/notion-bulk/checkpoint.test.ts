import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { commit, withCheckpoint } from './checkpoint';

const temporaryCheckpoint = async (t: { after: (f: () => void) => void }) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsuzunowa-checkpoint-'));
  t.after(() => void rm(directory, { recursive: true, force: true }));
  return directory;
};

test('the checkpoint syncs on its log, not on every row', async (t) => {
  await withCheckpoint(await temporaryCheckpoint(t), async (db) => {
    const journal = db.prepare('PRAGMA journal_mode').get() as {
      journal_mode: string;
    };
    assert.equal(journal.journal_mode, 'wal');
    // 0 off, 1 normal, 2 full. A run of a million rows under full spends
    // hours waiting on the disk rather than on the server.
    const sync = db.prepare('PRAGMA synchronous').get() as {
      synchronous: number;
    };
    assert.equal(sync.synchronous, 1);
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
