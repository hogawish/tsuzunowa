import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { putMeta, withCheckpoint } from './checkpoint';
import { readFollowupCandidate } from './repair-preview';

const binding = {
  sha256: 'b'.repeat(64),
  selection: {
    target: {
      apiUrl: 'http://localhost',
      workspaceId: 'workspace',
      userId: 'user',
      parentId: 'root',
    },
  },
};

// The repair names nodes by their workspace identifiers, so the fixture
// uses identifiers of that shape rather than readable labels.
const nid = (label: string) => label.padEnd(28, '0');
const pages = [
  { name: 'alpha', tables: ['0'] },
  { name: 'beta', tables: ['0', '1'] },
] as const;
const viewId = (page: string, table: string) => nid(page + 'view' + table);
const blockId = (page: string, table: string) => nid(page + 'block' + table);

// Two pages, one of which embeds two tables of the same database, so the
// candidate has to name the block that shows each view and not merely the
// page it sits on.
async function seed(output: string) {
  await withCheckpoint(output, async (db) => {
    putMeta(db, 'binding', binding);
    putMeta(db, 'summary', { warnings: [] });
    const insert = db.prepare(
      'INSERT INTO nodes(id,path,parent_id,attrs,created) VALUES(?,?,?,?,?)'
    );
    insert.run(
      nid('db'),
      'Books.html',
      'root',
      JSON.stringify({
        type: 'database',
        name: 'Books',
        parentId: 'root',
        fields: {},
      }),
      1
    );
    // The view the database owns. It is not an embed's view, so it must
    // stay out of every batch.
    insert.run(
      nid('dbview'),
      'Books.html#table-view',
      nid('db'),
      JSON.stringify({
        type: 'database_view',
        layout: 'table',
        parentId: nid('db'),
        name: 'Imported table',
        index: 'a0',
      }),
      1
    );
    const body = (blocks: Record<string, unknown>) => {
      const doc = new YDoc();
      doc.update(richTextContentSchema, { type: 'rich_text', blocks });
      return JSON.stringify({
        type: 'document.update',
        data: { data: doc.getEncodedState() },
      });
    };
    const addBody = db.prepare(
      'INSERT INTO body_updates(node_id,position,payload,saved) VALUES(?,?,?,?)'
    );
    for (const { name, tables } of pages) {
      insert.run(
        nid(name),
        name + '.html',
        'root',
        JSON.stringify({ type: 'page', name, parentId: 'root' }),
        1
      );
      const blocks: Record<string, unknown> = {};
      for (const table of tables) {
        insert.run(
          viewId(name, table),
          name + '.html#inline-db-' + table + '#linked-view',
          nid('db'),
          JSON.stringify({
            type: 'database_view',
            layout: 'table',
            parentId: nid('db'),
            name: 'Imported view ' + table,
            index: 'a' + table,
          }),
          1
        );
        blocks[blockId(name, table)] = {
          id: blockId(name, table),
          type: 'database',
          index: 'a' + table,
          parentId: nid(name),
          attrs: {
            inline: true,
            sourceDatabaseId: nid('db'),
            sourceViewId: viewId(name, table),
          },
        };
      }
      addBody.run(nid(name), 0, body(blocks), 1);
    }
  });
}

const read = async (
  output: string,
  selection: { batch: number; size: number }
) => {
  const found = await readFollowupCandidate(
    output,
    { kind: 'inline-views', ...selection },
    binding
  );
  assert('candidate' in found, 'Expected a candidate, not a list.');
  const candidate = found.candidate;
  assert.equal(candidate.kind, 'inline-views');
  return {
    views: candidate.kind === 'inline-views' ? candidate.views : [],
    evidence: found.source.evidence,
  };
};

test('names every embedded view with the block that shows it', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'notion-inline-views-'));
  try {
    await seed(fixture);
    const found = await read(fixture, { batch: 0, size: 200 });
    assert.deepEqual(found.views, [
      {
        pageId: nid('alpha'),
        blockId: blockId('alpha', '0'),
        viewId: viewId('alpha', '0'),
        databaseId: nid('db'),
      },
      {
        pageId: nid('beta'),
        blockId: blockId('beta', '0'),
        viewId: viewId('beta', '0'),
        databaseId: nid('db'),
      },
      {
        pageId: nid('beta'),
        blockId: blockId('beta', '1'),
        viewId: viewId('beta', '1'),
        databaseId: nid('db'),
      },
    ]);
    assert.deepEqual(found.evidence, {
      plannedViews: 3,
      batch: 0,
      batches: 1,
      firstPath: 'alpha.html#inline-db-0#linked-view',
      lastPath: 'beta.html#inline-db-1#linked-view',
    });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('takes the batches in a fixed order and stops after the last one', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'notion-inline-views-'));
  try {
    await seed(fixture);
    const batch = async (batch: number) =>
      (await read(fixture, { batch, size: 2 })).views.map(
        (view) => view.viewId
      );
    assert.deepEqual(await batch(0), [
      viewId('alpha', '0'),
      viewId('beta', '0'),
    ]);
    assert.deepEqual(await batch(1), [viewId('beta', '1')]);
    await assert.rejects(batch(2), /No embedded views in this batch/);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('refuses a view whose page does not show it', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'notion-inline-views-'));
  try {
    await seed(fixture);
    await withCheckpoint(fixture, async (db) => {
      db.prepare('DELETE FROM body_updates WHERE node_id=?').run(nid('alpha'));
    });
    await assert.rejects(
      read(fixture, { batch: 0, size: 200 }),
      /Expected one block showing/
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
