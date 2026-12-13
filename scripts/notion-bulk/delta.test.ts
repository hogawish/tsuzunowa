import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { putMeta, withCheckpoint } from './checkpoint';
import { deltaSchema, syncDelta } from './delta';
import type { RecordMetadata, RecordValues } from './transfer';

test('sync resumes an unacknowledged update without another write and preserves a destination edit', async (t) => {
  const output = await mkdtemp(join(tmpdir(), 'notion-delta-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const databaseId = '0'.repeat(26) + 'db';
  const recordId = '1'.repeat(26) + 'rc';
  const fieldId = '2'.repeat(26) + 'fd';
  const sourceDatabaseId = 'a'.repeat(32);
  const dataSourceId = 'b'.repeat(32);
  const sourceRecordId = 'c'.repeat(32);
  const since = '2026-12-13T00:00:00.000Z';
  const now = () => new Date('2026-12-13T01:00:00.000Z');
  const target = {
    apiUrl: 'http://localhost',
    workspaceId: 'workspace',
    userId: 'user',
    parentId: 'parent',
  };
  const config = deltaSchema.parse({
    databaseId,
    dataSourceId,
    since,
    fields: { note: 'Notes' },
  });
  let row: RecordMetadata = {
    id: recordId,
    databaseId,
    name: 'Original',
    fields: {
      [fieldId]: { type: 'text', value: 'ZIP notes' },
    },
  };
  let writes = 0;
  const client = {
    record: async () => row,
    updateRecord: async (
      id: string,
      dbId: string,
      expected: RecordValues,
      next: RecordValues
    ) => {
      assert.equal(id, recordId);
      assert.equal(dbId, databaseId);
      assert.equal(expected.name, 'Original');
      assert.deepEqual(expected.fields, { [fieldId]: 'ZIP notes' });
      assert.deepEqual(next.fields, { [fieldId]: 'Notion notes' });
      row = {
        ...row,
        name: next.name,
        fields: { [fieldId]: { type: 'text', value: 'Notion notes' } },
      };
      writes++;
      throw new Error('Response lost after commit');
    },
  };
  const editedAt = '2026-12-13T00:59:30.000Z';
  let sourceTitle = 'Notion update';
  const api = {
    get: async () => ({
      object: 'data_source',
      id: dataSourceId,
      parent: { database_id: sourceDatabaseId },
      properties: {
        Name: { type: 'title', id: 'title' },
        Notes: { type: 'rich_text', id: 'note' },
      },
    }),
    async *paginate() {
      yield {
        object: 'page',
        id: sourceRecordId,
        last_edited_time: editedAt,
        parent: { data_source_id: dataSourceId },
        properties: {
          Name: {
            id: 'title',
            type: 'title',
            title: [{ plain_text: sourceTitle }],
          },
          Notes: {
            id: 'note',
            type: 'rich_text',
            rich_text: [{ plain_text: 'Notion notes' }],
          },
        },
      };
    },
  };
  const run = (dryRun = false) =>
    withCheckpoint(output, (db) =>
      syncDelta(db, client, target, config, output, dryRun, api, now)
    );
  await withCheckpoint(output, async (db) => {
    const insert = db.prepare(
      'INSERT INTO nodes(id,path,parent_id,attrs,created) VALUES(?,?,?,?,1)'
    );
    insert.run(
      databaseId,
      'Tasks ' + sourceDatabaseId + '.csv',
      target.parentId,
      JSON.stringify({
        type: 'database',
        name: 'Tasks',
        parentId: target.parentId,
        fields: {
          [fieldId]: { id: fieldId, type: 'text', name: 'Notes', index: 'a0' },
        },
      })
    );
    insert.run(
      recordId,
      'Tasks/Original ' + sourceRecordId + '.html',
      databaseId,
      JSON.stringify({ ...row, type: 'record', parentId: databaseId })
    );
    putMeta(db, 'verification', { records: 1 });
  });
  assert.equal((await run(true)).wouldUpdate, 1);
  assert.equal(writes, 0);
  await assert.rejects(run(), /Response lost after commit/);
  const interrupted = JSON.parse(
    await readFile(join(output, 'migration-report.sync.json'), 'utf8')
  );
  assert.equal(interrupted.status, 'incomplete');
  assert.deepEqual(interrupted.differences, [
    {
      code: 'record-write-unconfirmed',
      source: { id: sourceRecordId },
      destination: { id: recordId },
    },
  ]);
  const resumed = await run();
  assert.equal(resumed.unchanged, 1);
  assert.equal(resumed.reconciled, 1);
  assert.equal((await run()).updated, 0);
  assert.equal(writes, 1);
  row = { ...row, name: 'Local edit' };
  sourceTitle = 'Second Notion update';
  const conflict = await run();
  assert.equal(conflict.conflicts, 1);
  assert.equal(row.name, 'Local edit');
  assert.equal(writes, 1);
  const report = JSON.parse(
    await readFile(join(output, 'migration-report.sync.json'), 'utf8')
  );
  assert.equal(report.status, 'incomplete');
  assert.deepEqual(report.sync.columns, [
    { sourceId: 'note', targetId: fieldId, name: 'Notes' },
  ]);
  assert.deepEqual(report.differences, [
    {
      code: 'destination-record-changed',
      source: { id: sourceRecordId },
      destination: { id: recordId },
    },
  ]);
});
