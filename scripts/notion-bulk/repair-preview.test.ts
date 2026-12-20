import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { putMeta, withCheckpoint } from './checkpoint';
import { readLinkedRepairCandidate } from './repair-preview';

const binding = {
  sha256: 'a'.repeat(64),
  selection: {
    target: {
      apiUrl: 'http://localhost',
      workspaceId: 'workspace',
      userId: 'user',
      parentId: 'root',
    },
  },
};
const pagePath = 'Parent.html';
const tablePath = pagePath + '#inline-db-0';
const sourcePath = 'Books.html';

test('reconstructs a projected table from a generic-warning import without using new plan IDs', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'notion-repair-preview-'));
  const original = join(fixture, 'original');
  const proposed = join(fixture, 'proposed');

  async function seed(
    output: string,
    prefix: string,
    target = binding.selection.target,
    ambiguousFields = false
  ) {
    await withCheckpoint(output, async (db) => {
      putMeta(db, 'binding', { ...binding, selection: { target } });
      // Older checkpoints may only have an aggregate warning.
      putMeta(db, 'summary', { warnings: ['Kept an embedded table'] });
      const insert = db.prepare(
        'INSERT INTO nodes(id,path,parent_id,attrs,created) VALUES(?,?,?,?,?)'
      );
      const id = (label: string) => prefix + '-' + label;
      const created = prefix === 'old' ? 1 : 0;
      insert.run(
        id('page'),
        pagePath,
        'root',
        JSON.stringify({ type: 'page', name: 'Parent', parentId: 'root' }),
        created
      );
      const field = {
        id: id('status'),
        type: 'select',
        name: 'Status',
        index: 'a0',
      };
      const fields = {
        [field.id]: field,
        ...(ambiguousFields && {
          [id('duplicate')]: { ...field, id: id('duplicate') },
        }),
      };
      insert.run(
        id('db'),
        sourcePath,
        'root',
        JSON.stringify({
          type: 'database',
          name: 'Books',
          parentId: 'root',
          fields,
        }),
        created
      );
      for (const name of ['Alpha', 'Beta', 'Gamma']) {
        insert.run(
          id(name),
          sourcePath + '#' + name,
          id('db'),
          JSON.stringify({
            type: 'record',
            name,
            parentId: id('db'),
            databaseId: id('db'),
            fields: {},
          }),
          created
        );
      }

      if (created) {
        insert.run(
          id('copy'),
          tablePath,
          id('page'),
          JSON.stringify({
            type: 'database',
            name: 'Subset copy',
            parentId: id('page'),
            fields: {},
          }),
          created
        );
        const doc = new YDoc();
        doc.update(richTextContentSchema, {
          type: 'rich_text',
          blocks: {
            block: {
              id: 'block',
              type: 'database',
              index: 'a0',
              parentId: id('page'),
              attrs: { id: id('copy'), inline: true },
            },
          },
        });
        const payload = {
          type: 'document.update',
          data: { data: doc.getEncodedState() },
        };
        db.prepare(
          'INSERT INTO body_updates(node_id,position,payload,saved) VALUES(?,?,?,?)'
        ).run(id('page'), 0, JSON.stringify(payload), 1);
      } else {
        insert.run(
          id('view'),
          tablePath + '#linked-view',
          id('db'),
          JSON.stringify({
            type: 'database_view',
            layout: 'table',
            parentId: id('db'),
            name: 'Projected books',
            index: 'a1',
            manualSort: true,
            manualRowOrder: [id('Beta'), id('Alpha')],
            recordIds: [id('Beta'), id('Alpha')],
            nameWidth: 300,
            fields: {
              name: { id: 'name', index: 'a0', display: true },
              [field.id]: {
                id: field.id,
                index: 'a1',
                display: true,
                width: 120,
              },
            },
          }),
          created
        );
      }
    });
  }

  try {
    await seed(original, 'old');
    await seed(proposed, 'new');
    const originalFile = join(original, 'migration.sqlite');
    const proposedFile = join(proposed, 'migration.sqlite');
    const before = await Promise.all([
      readFile(originalFile),
      readFile(proposedFile),
    ]);
    assert.deepEqual(
      await readLinkedRepairCandidate(original, proposed, undefined, binding),
      {
        schemaVersion: 1,
        status: 'candidate-list',
        entries: [{ tablePath, viewName: 'Projected books' }],
      }
    );
    const candidate = await readLinkedRepairCandidate(
      original,
      proposed,
      tablePath,
      binding
    );
    assert(candidate.status === 'candidate');
    assert.equal(candidate.needsLiveReadback, true);
    assert.equal(candidate.pageId, 'old-page');
    assert.equal(candidate.blockId, 'block');
    assert.equal(candidate.oldCopyId, 'old-copy');
    assert.equal(candidate.sourceDatabaseId, 'old-db');
    assert.equal(candidate.selection, 'exported-row-snapshot');
    assert.deepEqual(
      candidate.rows.map((row) => row.id),
      ['old-Beta', 'old-Alpha']
    );
    assert.deepEqual(
      candidate.columns.map((column) => column.id),
      ['name', 'old-status']
    );
    assert.equal(candidate.columns[1]?.type, 'select');
    assert.deepEqual(
      await Promise.all([readFile(originalFile), readFile(proposedFile)]),
      before
    );
    await assert.rejects(
      readLinkedRepairCandidate(original, proposed, tablePath, {
        ...binding,
        sha256: 'b'.repeat(64),
      }),
      /ZIP fingerprints differ/
    );
    await assert.rejects(
      readLinkedRepairCandidate(
        original,
        proposed,
        pagePath + '#inline-db-1',
        binding
      ),
      /original inline database/
    );
    const anotherTarget = join(fixture, 'another-target');
    await seed(anotherTarget, 'new', {
      ...binding.selection.target,
      workspaceId: 'other',
    });
    await assert.rejects(
      readLinkedRepairCandidate(original, anotherTarget, tablePath, binding),
      /Migration destinations differ/
    );
    const appliedTarget = {
      ...binding.selection.target,
      workspaceId: 'applied',
      parentId: 'applied-root',
    };
    await withCheckpoint(original, async (db) => {
      putMeta(db, 'portableDestination', true);
      putMeta(db, 'destination', appliedTarget);
    });
    await withCheckpoint(proposed, async (db) => {
      putMeta(db, 'portableDestination', true);
    });
    await assert.rejects(
      readLinkedRepairCandidate(original, proposed, tablePath, binding),
      /Migration destinations differ/
    );
    const actual = await readLinkedRepairCandidate(
      original,
      proposed,
      tablePath,
      {
        ...binding,
        selection: { target: appliedTarget },
      }
    );
    assert.equal(actual.status, 'candidate');
    assert.equal(actual.workspaceId, appliedTarget.workspaceId);
    await withCheckpoint(original, async (db) => {
      db.exec(
        "DELETE FROM meta WHERE name IN ('portableDestination','destination')"
      );
    });
    await withCheckpoint(proposed, async (db) => {
      db.exec("DELETE FROM meta WHERE name='portableDestination'");
    });
    const duplicateFields = join(fixture, 'duplicate-fields');
    await seed(duplicateFields, 'old', binding.selection.target, true);
    await assert.rejects(
      readLinkedRepairCandidate(duplicateFields, proposed, tablePath, binding),
      /one original source field/
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
