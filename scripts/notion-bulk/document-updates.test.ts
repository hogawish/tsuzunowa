import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import type { Block } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { bodyMutations, withCheckpoint } from './checkpoint';
import { planDocument } from './document-updates';

const pageId = 'pageid';

function paragraph(
  id: string,
  text: string,
  index: string,
  parentId = pageId
): Block {
  return {
    id,
    type: 'paragraph',
    parentId,
    index,
    content: [{ type: 'text', text }],
  };
}

test('splits an oversized document into ordered deltas for the original page and block IDs', () => {
  const largeText = 'Z字😀'.repeat(500);
  const parent = { ...paragraph('parent', 'Intro', 'a0'), type: 'blockquote' };
  const child = paragraph('child', largeText, 'a0', parent.id);
  child.content![0]!.marks = [
    { type: 'link', attrs: { href: '/workspace/sibling' } },
  ];
  const blocks = {
    parent,
    child,
    tail: paragraph('tail', 'After the large block', 'a1'),
  };
  const limit = 1024;
  const plan = planDocument(pageId, blocks, limit);
  assert.equal(plan.blocked, false);
  assert(plan.bytes > limit);
  assert(plan.updates.length > 2);
  assert.equal(
    new Set(plan.updates.map((update) => update.data.updateId)).size,
    plan.updates.length
  );

  const state = new YDoc();
  for (const update of plan.updates) {
    assert.equal(update.data.documentId, pageId);
    assert(Buffer.byteLength(JSON.stringify({ mutations: [update] })) <= limit);
    state.applyUpdate(update.data.data);
  }
  const result = state.getObject<{
    type: string;
    blocks: Record<string, Block>;
  }>();
  assert.equal(result.type, 'rich_text');
  const savedChild = result.blocks.child!;
  assert(savedChild.content && savedChild.content.length > 1);
  assert.equal(savedChild.content.map(({ text }) => text).join(''), largeText);
  for (const leaf of savedChild.content)
    assert.deepEqual(leaf.marks, child.content![0]!.marks);
  assert.deepEqual(
    { ...result.blocks, child: { ...savedChild, content: child.content } },
    blocks
  );
});

test('lists a block as unsplittable when the marks alone exceed the request limit', () => {
  const paragraphWithMark = paragraph('blocked', 'Link', 'a0');
  paragraphWithMark.content![0]!.marks = [
    {
      type: 'link',
      attrs: { href: 'https://example.invalid/' + 'x'.repeat(4096) },
    },
  ];
  const plan = planDocument(pageId, { blocked: paragraphWithMark }, 1024);
  assert.equal(plan.blocked, true);
  assert.equal(plan.updates.length, 0);
  assert(plan.bytes > 1024);
});

test('keeps saved and pending updates when opening a first-preview checkpoint', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-old-checkpoint-'));
  try {
    const update = planDocument(pageId, {
      a: paragraph('a', 'Previously saved', 'a0'),
    }).updates[0]!;
    const original = new DatabaseSync(join(temporary, 'migration.sqlite'));
    original.exec(`
      CREATE TABLE nodes (id TEXT PRIMARY KEY, path TEXT, parent_id TEXT,
        attrs TEXT, body TEXT, created INTEGER, saved INTEGER)
    `);
    const insert = original.prepare(
      'INSERT INTO nodes VALUES (?, ?, ?, ?, ?, 1, ?)'
    );
    insert.run(pageId, 'A.html', 'root', '{}', JSON.stringify(update), 1);
    const pending = planDocument('pending', {
      b: paragraph('b', 'Still pending', 'a0', 'pending'),
    }).updates[0]!;
    insert.run('pending', 'B.html', 'root', '{}', JSON.stringify(pending), 0);
    original.exec(`
      CREATE TABLE files (id TEXT PRIMARY KEY, owner TEXT, path TEXT, size INTEGER, location TEXT, hash TEXT);
      INSERT INTO files VALUES ('done', 'root', 'done.png', 10, '/saved', 'old-sha');
      INSERT INTO files VALUES ('inflight', 'root', 'inflight.png', 10, NULL, NULL);
      INSERT INTO files VALUES ('fresh', 'root', 'fresh.png', 10, NULL, NULL);
    `);
    original.close();

    for (let pass = 0; pass < 2; pass++) {
      await withCheckpoint(temporary, async (db) => {
        assert.deepEqual([...bodyMutations(db, pageId)], [update]);
        assert.deepEqual([...bodyMutations(db, 'pending')], [pending]);
        assert.deepEqual(
          db
            .prepare('SELECT saved FROM body_updates ORDER BY rowid')
            .all()
            .map(({ saved }) => saved),
          [1, 0]
        );
        assert.deepEqual(
          db
            .prepare(
              'SELECT verified, upload_started FROM files ORDER BY rowid'
            )
            .all()
            .map(({ verified, upload_started }) => [verified, upload_started]),
          [
            [1, 0],
            [0, 1],
            [0, 0],
          ]
        );
      });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
