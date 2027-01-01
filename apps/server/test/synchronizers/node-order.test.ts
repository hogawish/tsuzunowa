import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  generateId,
  IdType,
  type DocumentContent,
  type NodeAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { nodeUpdatesMergeHandler } from '@colanode/server/jobs/node-updates-merge';
import { config } from '@colanode/server/lib/config';
import { setCounter } from '@colanode/server/lib/counters';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import {
  fetchNode,
  readNodeCatchUp,
  updateNode,
} from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

import {
  createAccount,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

/*
 * A device passes over an update of a node or a document that is not later than
 * the one it holds. So updates to the same one have to become visible in the
 * order of their revisions, for every way to read them.
 */

let scope: { workspaceId: string; userId: string };
let rootId: string;
const original = { ...config.jobs };

beforeAll(async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  scope = { workspaceId: workspace.id, userId: user.id };
  rootId = await createSpaceNode(scope);
  const merge = {
    enabled: true as const,
    cron: '',
    batchSize: 500,
    mergeWindow: 3600,
    cutoffWindow: 7200,
  };
  Object.assign(config.jobs, {
    nodeUpdatesMerge: merge,
  });
});
afterAll(() => {
  Object.assign(config.jobs, original);
});

const createPage = () => createPageNode({ ...scope, parentId: rootId, rootId });
const rename = (nodeId: string, name: string) =>
  updateNode({
    ...scope,
    nodeId,
    updater: (attributes) => ({ ...attributes, name }) as NodeAttributes,
  });

it('does not let an edit follow updates that were merged meanwhile', async () => {
  const id = await createPage();
  const write = (db: Kysely<DatabaseSchema>) =>
    db
      .insertInto('node_updates')
      .values({
        id: generateId(IdType.Update),
        node_id: id,
        root_id: rootId,
        workspace_id: scope.workspaceId,
        data: new YDoc().getState(),
        created_at: new Date(),
        created_by: scope.userId,
      })
      .execute();
  const readUpdates = () =>
    database
      .selectFrom('node_updates')
      .select('revision')
      .where('node_id', '=', id)
      .execute();
  await write(database);
  // Newer ones are kept as they are for the history.
  await sql`update node_updates
    set received_at = received_at - interval '40 days',
      created_at = created_at - interval '40 days'
    where node_id = ${id}`.execute(database);
  // The job stops at the rows of the other tests, which are too new.
  const first = (await readUpdates())
    .map(({ revision }) => BigInt(revision))
    .reduce((least, revision) => (revision < least ? revision : least));
  await setCounter(database, 'node.updates.merge.cursor', first - 1n);
  const node = await fetchNode(id);

  // The edit has its revision, and has not come to the node itself yet.
  const trx = await database.startTransaction().execute();
  try {
    await write(trx);
    await nodeUpdatesMergeHandler({ type: 'node.updates.merge' });
    expect(await readUpdates()).toHaveLength(1);
    const saved = await trx
      .updateTable('nodes')
      .set({ updated_at: new Date() })
      .where('id', '=', id)
      .where('revision', '=', node!.revision)
      .returning('id')
      .execute();
    // So it is given up here, and begins again with a later revision.
    expect(saved).toEqual([]);
  } finally {
    await trx.rollback().execute();
  }

  // Rows come back in any order, so the merged one is read while it is alone.
  const [merged] = await readUpdates();
  expect(await rename(id, 'Later')).toBe(true);
  const later = (await readUpdates()).filter(
    ({ revision }) => revision !== merged!.revision
  );
  expect(later).toHaveLength(1);
  expect(BigInt(later[0]!.revision)).toBeGreaterThan(BigInt(merged!.revision));
});

it('starts over when a body changes while it is being written', async () => {
  const id = await createPage();
  await createDocument({
    ...scope,
    nodeId: id,
    content: { type: 'rich_text', blocks: {} },
  });
  const paragraph = (blockId: string) => ({
    id: blockId,
    type: 'paragraph' as const,
    parentId: id,
    index: 'a0',
    content: [{ type: 'text' as const, text: 'x' }],
  });
  const add = (content: DocumentContent, blockId: string) => ({
    ...content,
    blocks: { ...content.blocks, [blockId]: paragraph(blockId) },
  });
  const [first, second] = [generateId(IdType.Block), generateId(IdType.Block)];
  let other: Promise<unknown> | undefined;
  const saved = await updateDocument({
    ...scope,
    documentId: id,
    updater: (content) => {
      other ??= updateDocument({
        ...scope,
        documentId: id,
        updater: (content) => add(content, first),
      });
      return add(content, second);
    },
  });
  expect(saved).not.toBeNull();
  await other;
  const document = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', id)
    .executeTakeFirst();
  expect(Object.keys(document!.content.blocks!).sort()).toEqual(
    [first, second].sort()
  );
});

it('hands over every update of a page that many change at once', async () => {
  const nodeId = await createPage();
  const received = new Set<string>();
  let after = '0';
  const catchUp = async () => {
    const updates = await readNodeCatchUp(
      { id: scope.workspaceId, user: { id: scope.userId } } as WorkspaceContext,
      [{ id: nodeId, after }]
    );
    for (const update of updates) {
      // What a device does with an update that is not later than what it has.
      if (BigInt(update.revision) <= BigInt(after)) continue;
      received.add(update.id);
      after = update.revision;
    }
  };
  let isWriting = true;
  const reading = (async () => {
    while (isWriting) await catchUp();
  })();
  await Promise.all(
    Array.from({ length: 6 }, async (_, person) => {
      for (let index = 0; index < 25; index++) {
        await rename(nodeId, `${person} ${index}`);
        if (person === 0 && index % 5 === 0)
          await database
            .updateTable('node_updates')
            .set({ created_at: new Date(Date.now() - 24 * 3600_000) })
            .where('node_id', '=', nodeId)
            .execute();
      }
    })
  );
  isWriting = false;
  await reading;
  await catchUp();

  const sent = await database
    .selectFrom('node_updates')
    .select('id')
    .where('node_id', '=', nodeId)
    .execute();
  expect(sent.length).toBeGreaterThan(20);
  expect(sent.filter(({ id }) => !received.has(id))).toEqual([]);
});
