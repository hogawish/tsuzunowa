import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  MutationStatus,
  type NodeAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { nodeCleanScanHandler } from '@colanode/server/jobs/node-clean-scan';
import { config } from '@colanode/server/lib/config';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import { fetchNode, persistNodeCreation } from '@colanode/server/lib/nodes';
import * as uploadCleanup from '@colanode/server/lib/storage/upload-cleanup';
import { jobService } from '@colanode/server/services/job-service';
import { NodeTombstoneSynchronizer } from '@colanode/server/synchronizers/node-tombstones';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
  createFileNode,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();

// What is kept in the trash has tests of its own.
const { days } = config.trash;

beforeAll(async () => {
  config.trash.days = 0;
  await app.ready();
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
});

afterAll(async () => {
  config.trash.days = days;
  vi.restoreAllMocks();
  await app.close();
});

const createFixture = async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const { token, device } = await createDevice({ accountId: account.id });
  const spaceId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
  });
  const send = async (mutation: object): Promise<MutationStatus> => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/mutations`,
      headers: buildAuthHeader(token),
      payload: { mutations: [mutation] },
    });
    expect(response.statusCode).toBe(200);
    return response.json().results[0].status;
  };
  const page = (parentId: string = spaceId): NodeAttributes => ({
    type: 'page',
    name: 'Page',
    parentId,
  });
  const remove = (nodeId: string) =>
    send({
      id: generateId(IdType.Mutation),
      createdAt: new Date().toISOString(),
      type: 'node.delete',
      data: { nodeId, rootId: spaceId, deletedAt: new Date().toISOString() },
    });
  return { account, workspace, user, device, spaceId, send, page, remove };
};

type Fixture = Awaited<ReturnType<typeof createFixture>>;

const addPage = (f: Fixture, parentId: string = f.spaceId) =>
  createPageNode({
    workspaceId: f.workspace.id,
    userId: f.user.id,
    parentId,
    rootId: f.spaceId,
  });

const addBody = (f: Fixture, pageId: string, childId: string) =>
  createDocument({
    nodeId: pageId,
    workspaceId: f.workspace.id,
    userId: f.user.id,
    content: {
      type: 'rich_text',
      blocks: {
        [childId]: {
          id: childId,
          type: 'page',
          parentId: pageId,
          index: 'a0',
          content: null,
          attrs: null,
        },
      },
    },
  });

/** What is stored of a node besides its tombstone, by table. */
const readLeftovers = async (id: string): Promise<string[]> => {
  const tables = [
    ['nodes', 'id'],
    ['node_updates', 'node_id'],
    ['documents', 'id'],
    ['document_updates', 'document_id'],
    ['uploads', 'file_id'],
  ] as const;
  const left: string[] = [];
  for (const [table, column] of tables) {
    const { rows } = await sql`
      SELECT 1 FROM ${sql.table(table)} WHERE ${sql.ref(column)} = ${id}
    `.execute(database);
    if (rows.length > 0) left.push(table);
  }
  return left;
};

const waitForBlockedQuery = () =>
  vi.waitFor(async () => {
    const { rows } = await sql`
      SELECT 1 FROM pg_locks WHERE NOT granted
    `.execute(database);
    expect(rows.length).toBeGreaterThan(0);
  });

const readTombstone = (id: string) =>
  database
    .selectFrom('node_tombstones')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

describe('a creation that is sent again after the node was deleted', () => {
  it('leaves the node deleted, and tells devices about it once more', async () => {
    const f = await createFixture();
    const id = generateId(IdType.Page);
    const creation = buildCreateNodeMutation({
      nodeId: id,
      attributes: f.page(),
    });
    expect(await f.send(creation)).toBe(MutationStatus.CREATED);
    expect(await f.remove(id)).toBe(MutationStatus.OK);
    // The cleanup that follows a deletion.
    await database
      .deleteFrom('node_updates')
      .where('node_id', '=', id)
      .execute();
    const { revision } = await readTombstone(id);

    expect(await f.send(creation)).toBe(MutationStatus.OK);
    expect(await fetchNode(id)).toBeNull();

    const synchronizer = new NodeTombstoneSynchronizer(
      'tombstones',
      {
        userId: f.user.id,
        workspaceId: f.workspace.id,
        accountId: f.account.id,
        deviceId: f.device.id,
      },
      { type: 'node.tombstones', rootId: f.spaceId },
      revision
    );
    const output = await synchronizer.fetchData();
    expect(output?.items.map(({ data }) => data.id)).toEqual([id]);
  });

  it('says nothing about a node of another Workspace', async () => {
    const f = await createFixture();
    const other = await createFixture();
    const id = generateId(IdType.Page);
    await other.send(
      buildCreateNodeMutation({ nodeId: id, attributes: other.page() })
    );
    await other.remove(id);
    const { revision } = await readTombstone(id);

    expect(
      await f.send(
        buildCreateNodeMutation({ nodeId: id, attributes: f.page() })
      )
    ).toBe(MutationStatus.NOT_FOUND);
    expect(await fetchNode(id)).toBeNull();
    expect((await readTombstone(id)).revision).toBe(revision);
  });

  it('leaves the node deleted when that happens while it is being created', async () => {
    const f = await createFixture();
    const id = generateId(IdType.Page);
    let answer: Promise<MutationStatus> | undefined;
    await database.transaction().execute(async (trx) => {
      const first = await persistNodeCreation(trx, {
        nodeId: id,
        rootId: f.spaceId,
        workspaceId: f.workspace.id,
        userId: f.user.id,
        attributes: f.page(),
      });
      answer = f.send(
        buildCreateNodeMutation({ nodeId: id, attributes: f.page() })
      );
      // Until the second creation waits for the first.
      await waitForBlockedQuery();
      await trx.deleteFrom('nodes').where('id', '=', id).execute();
      await trx
        .insertInto('node_tombstones')
        .values({
          id,
          root_id: f.spaceId,
          workspace_id: f.workspace.id,
          node_revision: first!.createdNode.revision,
          deleted_at: new Date(),
          deleted_by: f.user.id,
        })
        .execute();
    });

    expect(await answer).toBe(MutationStatus.OK);
    expect(await fetchNode(id)).toBeNull();
  });
});

describe('the cleanup of a deleted node', () => {
  it('is finished later when it could not be started', async () => {
    const f = await createFixture();
    const above = await addPage(f);
    const id = await addPage(f, above);
    const child = await addPage(f, id);
    const grandchild = await addPage(f, child);
    await addBody(f, above, id);
    await addBody(f, child, grandchild);
    vi.mocked(jobService.addJob).mockRejectedValueOnce(new Error('No queue.'));

    expect(await f.remove(id)).toBe(MutationStatus.OK);
    expect(await readLeftovers(child)).not.toEqual([]);
    await nodeCleanScanHandler({ type: 'node.clean.scan' });

    for (const gone of [id, child, grandchild]) {
      expect(await readLeftovers(gone)).toEqual([]);
      expect((await readTombstone(gone)).root_id).toBe(f.spaceId);
    }
    const body = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', above)
      .executeTakeFirstOrThrow();
    expect(body.content).toMatchObject({ blocks: {} });
    expect(Object.keys((body.content as { blocks: object }).blocks)).toEqual(
      []
    );
  });

  it('keeps what others write in the page above at the same time', async () => {
    const f = await createFixture();
    const above = await addPage(f);
    const id = await addPage(f, above);
    await addBody(f, above, id);
    await f.remove(id);

    const written = Array.from({ length: 3 }, () => generateId(IdType.Block));
    await Promise.all([
      nodeCleanHandler({
        type: 'node.clean',
        nodeId: id,
        parentId: above,
        workspaceId: f.workspace.id,
        userId: f.user.id,
      }),
      ...written.map((blockId, index) =>
        updateDocument({
          documentId: above,
          userId: f.user.id,
          workspaceId: f.workspace.id,
          updater: (content) => {
            content.blocks[blockId] = {
              id: blockId,
              type: 'paragraph',
              parentId: above,
              index: `b${index}`,
              content: [{ type: 'text', text: 'Written', marks: null }],
              attrs: null,
            };
            return content;
          },
        })
      ),
    ]);

    const { content } = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', above)
      .executeTakeFirstOrThrow();
    expect(Object.keys((content as { blocks: object }).blocks).sort()).toEqual(
      [...written].sort()
    );
  });

  it('goes on where it stopped', async () => {
    const f = await createFixture();
    const id = await addPage(f);
    const child = await addPage(f, id);
    const onlyBody = await addPage(f);
    await addBody(f, onlyBody, generateId(IdType.Page));
    for (const deleted of [id, onlyBody]) {
      await f.remove(deleted);
      await database
        .deleteFrom('node_updates')
        .where('node_id', '=', deleted)
        .execute();
    }

    await nodeCleanScanHandler({ type: 'node.clean.scan' });
    expect(await readLeftovers(child)).toEqual([]);
    expect(await readLeftovers(onlyBody)).toEqual([]);
  });

  it('comes back for a file that could not be removed', async () => {
    const f = await createFixture();
    const id = await addPage(f);
    const fileId = await createFileNode({
      workspaceId: f.workspace.id,
      userId: f.user.id,
      parentId: id,
      rootId: f.spaceId,
      size: 1,
    });
    await database
      .insertInto('uploads')
      .values({
        file_id: fileId,
        upload_id: generateId(IdType.Upload),
        workspace_id: f.workspace.id,
        root_id: f.spaceId,
        mime_type: 'text/plain',
        size: '1',
        path: 'missing/' + fileId,
        version_id: generateId(IdType.Version),
        created_at: new Date(),
        created_by: f.user.id,
      })
      .execute();
    await f.remove(id);
    const cleanUpload = vi
      .spyOn(uploadCleanup, 'cleanUpload')
      .mockRejectedValueOnce(new Error('The storage is away.'));

    await expect(
      nodeCleanHandler({
        type: 'node.clean',
        nodeId: id,
        parentId: f.spaceId,
        workspaceId: f.workspace.id,
        userId: f.user.id,
      })
    ).rejects.toThrow();
    cleanUpload.mockRestore();
    expect(await readLeftovers(fileId)).toEqual(['node_updates', 'uploads']);

    await nodeCleanScanHandler({ type: 'node.clean.scan' });
    expect(await readLeftovers(fileId)).toEqual([]);
  });

  it('keeps what no tombstone says was deleted', async () => {
    const f = await createFixture();
    const other = await createFixture();
    const tombstone = (id: string, g: Fixture) =>
      database
        .insertInto('node_tombstones')
        .values({
          id,
          root_id: g.spaceId,
          workspace_id: g.workspace.id,
          node_revision: null,
          deleted_at: new Date(),
          deleted_by: g.user.id,
        })
        .execute();
    // It moved out of another Space, and is still there.
    const moved = await addPage(f);
    const inMoved = await addPage(f, moved);
    await tombstone(moved, { ...f, spaceId: generateId(IdType.Space) });
    // Its parent went away, and nothing says why.
    const lost = await addPage(f);
    const inLost = await addPage(f, lost);
    await database.deleteFrom('nodes').where('id', '=', lost).execute();
    // The tombstone is one of another Workspace.
    const foreign = await addPage(f);
    const inForeign = await addPage(f, foreign);
    await database.deleteFrom('nodes').where('id', '=', foreign).execute();
    await tombstone(foreign, other);

    await nodeCleanScanHandler({ type: 'node.clean.scan' });
    for (const kept of [moved, inMoved, inLost, inForeign])
      expect(await readLeftovers(kept)).toEqual(['nodes', 'node_updates']);
    expect(await readLeftovers(lost)).toEqual(['node_updates']);
    expect(await readLeftovers(foreign)).toEqual(['node_updates']);
  });
});

describe('a creation inside something that is being deleted', () => {
  it.each(['the parent', 'a node above the parent'])(
    'waits for the deletion of %s and is refused',
    async (which) => {
      const f = await createFixture();
      const above = await addPage(f);
      const parent = await addPage(f, above);
      const id = generateId(IdType.Page);
      let answer: Promise<MutationStatus> | undefined;
      await database.transaction().execute(async (trx) => {
        await trx
          .deleteFrom('nodes')
          .where('id', '=', which === 'the parent' ? parent : above)
          .execute();
        answer = f.send(
          buildCreateNodeMutation({ nodeId: id, attributes: f.page(parent) })
        );
        await waitForBlockedQuery();
      });
      expect(await answer).toBe(MutationStatus.NOT_FOUND);
      expect(await readLeftovers(id)).toEqual([]);
    }
  );

  it('leaves nothing behind when both happen all the time', async () => {
    const f = await createFixture();
    const top = await addPage(f);
    const pages = [top];
    for (let level = 0; level < 4; level++)
      pages.push(await addPage(f, pages.at(-1)!));
    const ids = Array.from({ length: 80 }, () => generateId(IdType.Page));
    const creations = ids.map((nodeId, index) =>
      f.send(
        buildCreateNodeMutation({
          nodeId,
          attributes: f.page(pages[index % pages.length]),
        })
      )
    );
    const clean = () =>
      nodeCleanHandler({
        type: 'node.clean',
        nodeId: top,
        parentId: f.spaceId,
        workspaceId: f.workspace.id,
        userId: f.user.id,
      });
    const deletion = f.remove(top).then(() => Promise.all([clean(), clean()]));
    const [statuses] = await Promise.all([Promise.all(creations), deletion]);

    // No transaction had to be given up to end a deadlock.
    expect(statuses).not.toContain(MutationStatus.INTERNAL_SERVER_ERROR);
    await clean();
    for (const id of [...pages, ...ids])
      expect(await readLeftovers(id)).toEqual([]);
  });
});
