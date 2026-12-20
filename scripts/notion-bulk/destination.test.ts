import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import { richTextContentSchema, type Block } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { withArchive } from './archive';
import {
  attributes,
  bodyMutations,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import {
  bindBodyMutation,
  bindParentId,
  bindUpdate,
  PLACEHOLDER_PARENT_ID,
  PLACEHOLDER_WORKSPACE_ID,
  plannedHref,
} from './destination';
import { buildPlan } from './plan';
import { creation } from './transfer';

const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };
const page = (body: string) => '<div class="page-body">' + body + '</div>';

function encode(blocks: Record<string, Block>) {
  return new YDoc().update(richTextContentSchema, {
    type: 'rich_text',
    blocks,
  })!;
}

function linkBlock(href: string, text = 'see here') {
  return {
    b1: {
      id: 'b1',
      type: 'paragraph',
      parentId: 'doc',
      index: 'a',
      content: [{ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] }],
    },
  } satisfies Record<string, Block>;
}

function hrefsOf(doc: YDoc) {
  const content = richTextContentSchema.parse(doc.getObject());
  return Object.values(content.blocks)
    .flatMap((block) => block.content ?? [])
    .flatMap((leaf) => leaf.marks ?? [])
    .map((mark) => String(mark.attrs?.href ?? ''))
    .filter(Boolean)
    .sort();
}

test('one plan reaches two destinations without being drawn again', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-destination-'));
  try {
    const zip = new Zip();
    zip.addFile('Top.html', Buffer.from(page('<p>Top</p>')));
    zip.addFile(
      'Top/A.html',
      Buffer.from(page('<p>Go to <a href="B.html">B</a></p>'))
    );
    zip.addFile(
      'Top/B.html',
      Buffer.from(page('<p>Return to <a href="A.html">A</a></p>'))
    );
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);

    await withCheckpoint(temporary, (db) =>
      withArchive(path, temporary, limits, async (archive) => {
        const summary = await buildPlan(db, archive, 'Migration');
        const fetch = (path: string) =>
          db
            .prepare('SELECT * FROM nodes WHERE path=?')
            .get(path) as PlannedNode;
        const a = fetch('Top/A.html');
        const b = fetch('Top/B.html');
        const root = db
          .prepare('SELECT * FROM nodes WHERE id=?')
          .get(summary.rootId) as PlannedNode;

        // Nothing in the plan names a workspace or a parent page.
        assert.equal(attributes(root).parentId, PLACEHOLDER_PARENT_ID);

        const sent = (nodeId: string, workspaceId: string) => {
          const doc = new YDoc();
          for (const update of bodyMutations(db, nodeId))
            doc.applyUpdate(bindBodyMutation(update, workspaceId).data.data);
          return hrefsOf(doc);
        };

        // Two destinations, one plan. A workspace identifier is 28 characters
        // in a running system; a shorter one exercises the length as well.
        for (const workspaceId of [
          '01maa1wzkrgw4acxecbna9bk2nwc',
          'otherworkspace',
        ]) {
          assert.deepEqual(sent(a.id, workspaceId), [
            '/' + workspaceId + '/' + b.id,
          ]);
          assert.deepEqual(sent(b.id, workspaceId), [
            '/' + workspaceId + '/' + a.id,
          ]);
        }

        // The root page follows the parent given at apply, and nothing below
        // it moves.
        for (const parentId of ['01maa1wzkrgw4acxecbna9bk2npg', 'elsewhere']) {
          const mutation = creation(root, parentId);
          assert.equal(mutation.type, 'node.create');
          if (mutation.type === 'node.create')
            assert.equal(
              (new YDoc(mutation.data.data).getObject() as { parentId: string })
                .parentId,
              parentId
            );
          const child = creation(a, parentId);
          if (child.type === 'node.create')
            assert.equal(
              (new YDoc(child.data.data).getObject() as { parentId: string })
                .parentId,
              attributes(a).parentId
            );
        }
      })
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('a bound update says what a named workspace would have planned', () => {
  const nodeId = '01maa1wzkrgw4acxecbna9bk2npg';
  const workspaceId = '01maa1wzkrgw4acxecbna9bk2nwc';
  const planned = encode(linkBlock(plannedHref(nodeId)));
  const bound = bindUpdate(planned, workspaceId);
  const named = encode(linkBlock('/' + workspaceId + '/' + nodeId));
  assert.deepEqual(
    new YDoc(bound).getObject(),
    new YDoc(named).getObject(),
    'binding must say what a direct plan says'
  );
  // Both identifiers are the same width, so a bound update is exactly the
  // size apply budgeted from the plan. (Two separately encoded documents
  // differ by their own Yjs client identifiers, so compare with the plan's.)
  assert.equal(bound.length, planned.length);
});

test('an update with no planned link is passed through untouched', () => {
  const update = encode(linkBlock('https://example.test/page'));
  assert.equal(bindUpdate(update, 'otherworkspace'), update);
});

test('text that only looks like a planned link is left alone', () => {
  const lookalike = plannedHref('01maa1wzkrgw4acxecbna9bk2npg') + '/and more';
  const update = encode(linkBlock('https://example.test/x', lookalike));
  const doc = new YDoc(bindUpdate(update, 'otherworkspace'));
  const content = richTextContentSchema.parse(doc.getObject());
  assert.equal(content.blocks.b1?.content?.[0]?.text, lookalike);
});

test('only the planned parent is replaced', () => {
  assert.equal(bindParentId(PLACEHOLDER_PARENT_ID, 'page'), 'page');
  assert.equal(bindParentId('already', 'page'), 'already');
  assert.equal(PLACEHOLDER_WORKSPACE_ID.length, 28);
});
