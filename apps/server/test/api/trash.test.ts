import { sql } from 'kysely';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  type DeletedNode,
  type DeletedNodeList,
  type DeletedNodeResult,
  type DocumentContent,
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  type NodeAttributes,
  type NodeRole,
} from '@colanode/core';
import { BODY_FORM, encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { cleanupHandler } from '@colanode/server/jobs/cleanup';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { nodeCleanScanHandler } from '@colanode/server/jobs/node-clean-scan';
import { config } from '@colanode/server/lib/config';
import { doEach, NOT_IN_TRASH } from '@colanode/server/lib/deleted-node-batch';
import * as deletedNodeList from '@colanode/server/lib/deleted-node-list';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import { clearMemberAccess } from '@colanode/server/lib/member-access';
import { createNode, fetchNode } from '@colanode/server/lib/nodes';
import { NodesAhead } from '@colanode/server/lib/nodes-ahead';
import { storage } from '@colanode/server/lib/storage';
import { readStorageUse } from '@colanode/server/lib/usage/storage-use';
import { jobService } from '@colanode/server/services/job-service';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
  createFileNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();

beforeAll(async () => {
  await app.ready();
  config.trash.days = 30;
  // One person does a lot here at once.
  config.rateLimits.deviceApi.limit = 10_000;
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
});
afterEach(() => {
  config.trash.days = 30;
});
afterAll(async () => {
  config.trash.days = 30;
  vi.restoreAllMocks();
  await app.close();
});

type Person = Awaited<ReturnType<typeof createPerson>>;

const createPerson = async (
  workspaceId: string,
  role: 'owner' | 'collaborator' | 'guest' = 'collaborator'
) => {
  const account = await createAccount();
  const user = await createUser({
    workspaceId,
    account,
    role: role as 'owner',
  });
  const { token, device } = await createDevice({ accountId: account.id });
  return { account, device, id: user.id, headers: buildAuthHeader(token) };
};

const createFixture = async () => {
  const founder = await createAccount();
  const workspace = await createWorkspace({ createdBy: founder.id });
  const admin = await createPerson(workspace.id, 'owner');
  const editor = await createPerson(workspace.id);
  const viewer = await createPerson(workspace.id);
  const outsider = await createPerson(workspace.id);

  const add = async (
    type: IdType,
    attributes: object,
    rootId?: string,
    userId = admin.id
  ) => {
    const nodeId = generateId(type);
    const created = await createNode({
      nodeId,
      rootId: rootId ?? nodeId,
      workspaceId: workspace.id,
      userId,
      attributes: attributes as NodeAttributes,
    });
    expect(created).toBe(true);
    return nodeId;
  };
  const space = (
    name = 'Studio',
    collaborators: Record<string, NodeRole> = {
      [admin.id]: 'admin',
      [editor.id]: 'editor',
      [viewer.id]: 'viewer',
    }
  ) =>
    add(IdType.Space, {
      type: 'space',
      name,
      visibility: 'private',
      collaborators,
    });
  const spaceId = await space();
  const page = (name: string, parentId = spaceId, rootId = spaceId) =>
    add(IdType.Page, { type: 'page', name, parentId }, rootId);

  const post = (person: Person, path: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/${path}`,
      headers: person.headers,
      payload,
    });
  const remove = async (nodeId: string, person = admin) => {
    const response = await post(person, 'mutations', {
      mutations: [
        {
          id: generateId(IdType.Mutation),
          createdAt: new Date().toISOString(),
          type: 'node.delete',
          data: {
            nodeId,
            rootId: spaceId,
            deletedAt: new Date().toISOString(),
          },
        },
      ],
    });
    expect(response.json().results[0].status).toBe(MutationStatus.OK);
  };
  const collect = (nodeId: string) =>
    nodeCleanHandler({
      type: 'node.clean',
      nodeId,
      workspaceId: workspace.id,
      userId: admin.id,
    });
  const runInTrash =
    (action: 'restore' | 'delete-forever') =>
    async (nodeId: string, person = admin) => {
      const response = await post(person, `deleted-nodes/${action}`, {
        nodeIds: [nodeId],
      });
      expect(response.statusCode, response.body).toBe(200);
      const [result] = response.json().results as DeletedNodeResult[];
      const { status, movedTo, message } = result!;
      if (status !== 'failed')
        return { status: 200, body: { status, movedTo } };
      expect(message).not.toContain('Something went wrong');
      return { status: message === NOT_IN_TRASH ? 403 : 409, body: null };
    };
  const restore = runInTrash('restore');
  const purge = runInTrash('delete-forever');
  const read = async (nodeId: string, person = admin) => {
    const response = await post(person, 'deleted-nodes/read', { nodeId });
    return response.statusCode === 200
      ? (response.json() as DeletedNode)
      : response.statusCode;
  };
  const write = (nodeId: string, blocks: object) =>
    createDocument({
      nodeId,
      workspaceId: workspace.id,
      userId: admin.id,
      content: { type: 'rich_text', blocks: blocks as never },
    });
  /** The ids that a device without a copy is sent for a Space. */
  const syncAll = async (rootId = spaceId, after = '0') => {
    const received = new Set<string>();
    for (let cursor = after; ; ) {
      const output = await new NodeUpdatesSynchronizer(
        'nodes',
        {
          userId: admin.id,
          workspaceId: workspace.id,
          accountId: admin.account.id,
          deviceId: admin.device.id,
        },
        { type: 'node.updates', rootId },
        cursor
      ).fetchData();
      if (!output || output.items.length === 0) return received;
      for (const item of output.items) {
        received.add(item.data.nodeId);
        cursor = item.cursor;
      }
    }
  };
  return {
    workspaceId: workspace.id,
    admin,
    editor,
    viewer,
    outsider,
    spaceId,
    add,
    space,
    page,
    post,
    remove,
    collect,
    restore,
    purge,
    read,
    write,
    syncAll,
  };
};

const block = (id: string, parentId: string, index: string, type = 'page') => ({
  [id]: { id, type, parentId, index, content: null, attrs: null },
});

const readBlocks = async (id: string) => {
  const row = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return (row.content as { blocks: Record<string, object> }).blocks;
};

/** All that is stored of some nodes, without what a restore renumbers. */
const snapshot = async (ids: string[]) => {
  const read = async (table: string, owner: string, order = owner) =>
    (
      await sql<{ row: Record<string, unknown> }>`
        SELECT to_jsonb(t) - 'revision' - 'updated_at' - 'updated_by' AS row
        FROM ${sql.table(table)} t WHERE ${sql.ref(owner)} = any(${ids})
        ORDER BY ${sql.ref(order)}, to_jsonb(t)::text
      `.execute(database)
    ).rows.map(({ row }) => row);
  return {
    nodes: await read('nodes', 'id'),
    paths: await read('node_paths', 'descendant_id'),
    updates: await read('node_updates', 'node_id', 'id'),
    documents: await read('documents', 'id'),
    documentUpdates: await read('document_updates', 'document_id', 'id'),
    history: await read('document_history', 'document_id'),
    reactions: await read('node_reactions', 'node_id'),
    interactions: await read('node_interactions', 'node_id'),
    uploads: await read('uploads', 'file_id'),
    shares: await read('page_shares', 'page_id'),
    grants: await read('workspace_group_grants', 'target_id'),
    limits: await read('space_download_limits', 'space_id'),
    reviews: await read('content_reviews', 'node_id', 'id'),
  };
};

const leftovers = async (ids: string[]) => {
  const left: string[] = [];
  for (const [table, rows] of Object.entries(await snapshot(ids)))
    if (rows.length > 0) left.push(table);
  const { rows } = await sql`
    SELECT 1 FROM deleted_nodes WHERE id = any(${ids})
    UNION ALL SELECT 1 FROM node_deletions WHERE node_id = any(${ids})
  `.execute(database);
  if (rows.length > 0) left.push('trash');
  return left;
};

const createGroup = async (
  {
    workspaceId,
    admin,
  }: Pick<Awaited<ReturnType<typeof createFixture>>, 'workspaceId' | 'admin'>,
  memberIds: string[]
) => {
  const id = generateId(IdType.Node);
  await sql`INSERT INTO workspace_groups
    (id, workspace_id, name, description, created_by, updated_by)
    VALUES (${id}, ${workspaceId}, 'Group', '', ${admin.id}, ${admin.id})`.execute(
    database
  );
  for (const userId of memberIds)
    await sql`INSERT INTO workspace_group_members
      (workspace_id, group_id, user_id, created_by)
      VALUES (${workspaceId}, ${id}, ${userId}, ${admin.id})`.execute(database);
  return id;
};
const grant = (
  {
    workspaceId,
    admin,
  }: Pick<Awaited<ReturnType<typeof createFixture>>, 'workspaceId' | 'admin'>,
  groupId: string,
  targetId: string,
  role: 'viewer' | 'editor'
) =>
  database
    .insertInto('workspace_group_grants')
    .values({
      workspace_id: workspaceId,
      group_id: groupId,
      target_id: targetId,
      role,
      created_by: admin.id,
    })
    .execute();
const share = (pageId: string, userId: string, role: 'viewer' | 'editor') =>
  database
    .insertInto('page_shares')
    .values({ page_id: pageId, viewer_id: userId, role })
    .execute();
/** Shares a page, and all below it, to edit. */
const shareAll = (pageId: string, userId: string) =>
  database
    .insertInto('page_shares')
    .values({
      page_id: pageId,
      viewer_id: userId,
      role: 'editor',
      include_everything: true,
    })
    .execute();
const addToSpace = (spaceId: string, userId: string) =>
  sql`UPDATE nodes SET attributes = jsonb_set(attributes,
    ${`{collaborators,${userId}}`}::text[], '"viewer"')
    WHERE id = ${spaceId}`.execute(database);
const removeFromSpace = (spaceId: string, userId: string) =>
  sql`UPDATE nodes SET attributes = attributes
    #- ${`{collaborators,${userId}}`}::text[]
    WHERE id = ${spaceId}`.execute(database);

describe('restoring', () => {
  it('brings a page back with all it held, as it was', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    const databaseId = await f.add(
      IdType.Database,
      { type: 'database', name: 'Table', parentId: child, fields: {} },
      f.spaceId
    );
    const record = await f.add(
      IdType.Record,
      {
        type: 'record',
        name: 'Row',
        parentId: databaseId,
        databaseId,
        fields: {},
      },
      f.spaceId
    );
    const ids = [top, child, databaseId, record];
    await f.write(top, block(child, top, 'a0'));
    await f.write(record, block('note', record, 'a0', 'paragraph'));
    await sql`INSERT INTO document_history
      (document_id, revision, captured_at, content)
      SELECT id, revision, now(), content FROM documents
      WHERE id = any(${ids})`.execute(database);
    await share(child, f.outsider.id, 'viewer');
    await grant(f, await createGroup(f, [f.outsider.id]), top, 'editor');
    await sql`INSERT INTO node_reactions
      (node_id, collaborator_id, reaction, root_id, workspace_id, created_at)
      VALUES (${top}, ${f.admin.id}, 'r', ${f.spaceId}, ${f.workspaceId}, now())
    `.execute(database);
    const before = await snapshot(ids);
    expect(before.history).toHaveLength(2);

    await f.remove(top);
    await f.collect(top);
    expect((await snapshot(ids)).nodes).toEqual([]);
    expect(await f.syncAll()).toEqual(new Set([f.spaceId]));
    expect(await f.read(top)).toMatchObject({
      name: 'Top',
      itemCount: 3,
      deletedBy: f.admin.id,
      canDeleteForever: true,
    });

    expect(await f.restore(top)).toEqual({
      status: 200,
      body: { status: 'restored', movedTo: null },
    });
    expect(await snapshot(ids)).toEqual(before);
    expect(await f.syncAll()).toEqual(new Set([f.spaceId, ...ids]));
    expect(await f.read(top)).toBe(403);
    const { rows } = await sql`SELECT 1 FROM node_tombstones
      WHERE id = any(${ids})`.execute(database);
    expect(rows).toEqual([]);

    // The same page goes on, and can be deleted and restored again.
    expect(
      await updateDocument({
        documentId: record,
        userId: f.admin.id,
        workspaceId: f.workspaceId,
        updater: (content) => {
          Object.assign(
            content.blocks!,
            block('more', record, 'a1', 'paragraph')
          );
          return content;
        },
      })
    ).not.toBeNull();
    await f.remove(top);
    expect((await f.restore(top)).status).toBe(200);
    expect(Object.keys(await readBlocks(record)).sort()).toEqual([
      'more',
      'note',
    ]);
  });

  it.each([true, false])(
    'keeps how far shares reach (deleted before it was stored: %s)',
    async (isOlder) => {
      const f = await createFixture();
      const top = await f.page('Top');
      await share(top, f.outsider.id, 'editor');
      await grant(f, await createGroup(f, [f.outsider.id]), top, 'editor');
      for (const table of ['page_shares', 'workspace_group_grants'])
        await sql`UPDATE ${sql.table(table)} SET include_everything = true
          WHERE ${sql.ref(table === 'page_shares' ? 'page_id' : 'target_id')} = ${top}`.execute(
          database
        );
      await f.remove(top);
      await f.collect(top);
      if (isOlder)
        await sql`UPDATE deleted_nodes SET
          page_shares = page_shares #- '{0,include_everything}',
          group_grants = group_grants #- '{0,include_everything}'
          WHERE id = ${top}`.execute(database);
      expect((await f.restore(top)).status).toBe(200);
      const { shares, grants } = await snapshot([top]);
      for (const rows of [shares, grants])
        expect(rows).toMatchObject([{ include_everything: !isOlder }]);
    }
  );

  it('sends it to a device that had read the whole Space', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    const { rows } = await sql<{ last: string }>`
      SELECT max(revision)::text AS last FROM node_updates
      WHERE root_id = ${f.spaceId}`.execute(database);
    await f.remove(top);
    await f.collect(top);
    await f.restore(top);
    expect(await f.syncAll(f.spaceId, rows[0]!.last)).toEqual(
      new Set([top, child])
    );
  });

  it('puts a page back into the body of its parent, where it was', async () => {
    const f = await createFixture();
    const parent = await f.page('Parent');
    const page = await f.page('Page', parent);
    await f.write(parent, {
      ...block('columns', parent, 'a0', 'paragraph'),
      ...block(page, 'columns', 'a5'),
      ...block('last', parent, 'a1', 'paragraph'),
    });
    const before = await readBlocks(parent);
    await f.remove(page);
    await f.collect(page);
    expect(Object.keys(await readBlocks(parent)).sort()).toEqual([
      'columns',
      'last',
    ]);
    await f.restore(page);
    expect(await readBlocks(parent)).toEqual(before);

    await f.remove(page);
    await f.collect(page);
    await updateDocument({
      documentId: parent,
      userId: f.admin.id,
      workspaceId: f.workspaceId,
      updater: (content) => {
        delete content.blocks!.columns;
        return content;
      },
    });
    await f.restore(page);
    const moved = (await readBlocks(parent))[page] as Record<string, string>;
    expect(moved.parentId).toBe(parent);
    expect(moved.index! > 'a1').toBe(true);
  });

  it('collects the rest first if that was not finished', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    const grandchild = await f.page('Grandchild', child);
    await f.remove(top);
    expect(await fetchNode(child)).not.toBeNull();
    expect((await f.restore(top)).status).toBe(200);
    expect((await snapshot([grandchild])).paths).toHaveLength(4);
    expect(await leftovers([])).toEqual([]);
  });

  it('keeps apart what was deleted before the page around it', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    const grandchild = await f.page('Grandchild', child);
    // The one below is still being collected when the next deletion starts.
    await f.remove(child);
    await f.remove(top);
    await f.collect(top);
    await f.collect(child);
    expect(await f.read(top)).toMatchObject({ itemCount: 0 });

    // Its parent is gone, so it goes to what is left above that.
    expect((await f.restore(child)).body).toEqual({
      status: 'restored',
      movedTo: { id: f.spaceId, name: 'Studio' },
    });
    expect((await fetchNode(child))!.parent_id).toBe(f.spaceId);
    expect((await snapshot([grandchild])).paths).toHaveLength(3);
    await f.restore(top);
    expect((await fetchNode(child))!.parent_id).toBe(f.spaceId);
  });

  it('follows a parent to another Space, without the shares', async () => {
    const f = await createFixture();
    const other = await f.space('Other', { [f.admin.id]: 'admin' });
    const parent = await f.page('Parent');
    const page = await f.page('Page', parent);
    await share(page, f.outsider.id, 'editor');
    await f.remove(page);
    await f.collect(page);
    const move = {
      nodeId: parent,
      originalParentId: f.spaceId,
      parentId: other,
    };
    const preview = await f.post(f.admin, 'space-moves/preview', move);
    const moved = await f.post(f.admin, 'space-moves/apply', {
      candidate: move,
      shares: 'keep',
      approval: preview.json().approval,
    });
    expect(moved.statusCode, moved.body).toBe(200);

    // They could edit it where it was, but not where it goes.
    expect((await f.restore(page, f.editor)).status).toBe(403);
    expect((await f.restore(page, f.outsider)).status).toBe(403);
    expect((await f.restore(page)).body.status).toBe('restored');
    const after = await snapshot([page]);
    expect(after.nodes[0]).toMatchObject({ root_id: other, parent_id: parent });
    expect(after.shares).toEqual([]);
    expect(await f.syncAll(other)).toEqual(new Set([other, parent, page]));
    expect(await f.syncAll()).toEqual(new Set([f.spaceId]));
  });

  it('brings a Space back with its people, groups and limits', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    const earlier = await f.page('Deleted earlier');
    const groupId = await createGroup(f, [f.outsider.id]);
    await grant(f, groupId, f.spaceId, 'editor');
    await sql`INSERT INTO space_download_limits
      (space_id, workspace_id, downloads, updated_by)
      VALUES (${f.spaceId}, ${f.workspaceId}, 'admins', ${f.admin.id})
    `.execute(database);
    const before = await snapshot([f.spaceId, page]);
    await f.remove(earlier);
    await f.remove(f.spaceId);
    await f.collect(f.spaceId);
    const access = () =>
      database
        .selectFrom('collaborations')
        .select(['collaborator_id', 'role'])
        .where('node_id', '=', f.spaceId)
        .where('deleted_at', 'is', null)
        .execute();
    expect(await access()).toEqual([]);

    expect(await f.read(earlier)).toBe(403);
    expect(await f.read(f.spaceId, f.editor)).toBe(403);
    expect((await f.restore(f.spaceId, f.outsider)).status).toBe(403);
    expect((await f.restore(f.spaceId)).body.status).toBe('restored');
    expect(await snapshot([f.spaceId, page])).toEqual(before);
    expect(
      Object.fromEntries(
        (await access()).map((row) => [row.collaborator_id, row.role])
      )
    ).toEqual({
      [f.admin.id]: 'admin',
      [f.editor.id]: 'editor',
      [f.viewer.id]: 'viewer',
      [f.outsider.id]: 'editor',
    });
    expect(await f.read(earlier)).toMatchObject({ name: 'Deleted earlier' });
  });

  it('brings back what was sent for approval, and what was approved', async () => {
    const f = await createFixture();
    const other = await f.space('Published', { [f.admin.id]: 'admin' });
    const add = async (status: string, publishedId: string | null) => {
      const nodeId = await f.page(status);
      const id = generateId(IdType.Node);
      await sql`INSERT INTO content_reviews
        (id, workspace_id, node_id, target_space_id, version, status, snapshot,
          submitted_by, submitted_at, published_node_id)
        VALUES (${id}, ${f.workspaceId}, ${nodeId}, ${other}, 1, ${status},
          '{"kept": null}', ${f.editor.id}, now(), ${publishedId})
      `.execute(database);
      return { id, nodeId };
    };
    const pending = await add('pending', null);
    const publishedId = await f.page('Copy', other, other);
    const published = await add('published', publishedId);
    await sql`UPDATE nodes SET attributes = attributes ||
      jsonb_build_object('publicationId', ${published.id}::text)
      WHERE id = ${publishedId}`.execute(database);
    const ids = [pending.nodeId, published.nodeId];
    const before = (await snapshot(ids)).reviews;
    expect(before).toHaveLength(2);

    for (const id of [...ids, other]) {
      await f.remove(id);
      await f.collect(id);
    }
    expect((await snapshot(ids)).reviews).toEqual([]);
    for (const id of ids) await f.restore(id);
    expect(
      (await snapshot(ids)).reviews.map((row) => !!row.target_deleted_at)
    ).toEqual([true, true]);
    await f.restore(other);
    expect((await snapshot(ids)).reviews).toEqual(before);
  });

  it('holds together while the deletion is still being collected', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const ids = [top];
    for (let index = 0; index < 30; index++)
      ids.push(await f.page(`Inside ${index}`, ids[index >> 1]));
    for (let round = 0; round < 10; round++) {
      await f.remove(top);
      const [restored] = await Promise.all([f.restore(top), f.collect(top)]);
      expect(restored.body.status).toBe('restored');
      expect((await snapshot(ids)).nodes).toHaveLength(ids.length);
    }
    expect(await f.syncAll()).toEqual(new Set([f.spaceId, ...ids]));
  });

  it('closes a direct page share as soon as the Space goes to the trash', async () => {
    const f = await createFixture();
    const page = await f.page('Shared');
    await f.write(page, block('text', page, 'a0', 'paragraph'));
    await share(page, f.outsider.id, 'viewer');
    const get = (path: string) =>
      app.inject({
        url: `/client/v1/workspaces/${f.workspaceId}/${path}`,
        headers: f.outsider.headers,
      });
    const read = async () => ({
      page: (await get(`page-shares/${page}`)).statusCode,
      mine: (await get('page-shares/mine')).json().pages.length,
      node: (await get(`browse/${page}`)).statusCode,
      body: (await get(`bodies/${page}/snapshot`)).statusCode,
      roots: (await get('browse')).json().items.length,
      found: (await f.post(f.outsider, 'bodies/search', { q: 'Shared' })).json()
        .results.length,
    });
    const open = {
      page: 200,
      mine: 1,
      node: 200,
      body: 200,
      roots: 1,
      found: 1,
    };
    const closed = {
      page: 404,
      mine: 0,
      node: 404,
      body: 404,
      roots: 0,
      found: 0,
    };
    expect(await read()).toEqual(open);
    await f.remove(f.spaceId);
    expect(await fetchNode(page)).toBeTruthy();
    expect(await read()).toEqual(closed);
    await f.collect(f.spaceId);
    expect(await read()).toEqual(closed);
    expect((await f.restore(f.spaceId)).status).toBe(200);
    expect(await read()).toEqual(open);
  });

  it('reports an overlapping restore as unchanged when another request finishes first', async () => {
    const f = await createFixture();
    const first = await f.page('First');
    const second = await f.page('Second');
    await f.remove(first);
    await f.remove(second);
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = deletedNodeList.readDeletedNode;
    const gate = vi
      .spyOn(deletedNodeList, 'readDeletedNode')
      .mockImplementationOnce(async (...args) => {
        reached.resolve();
        await resume.promise;
        return read(...args);
      });
    const batch = (who: Person, nodeIds: string[]) =>
      f.post(who, 'deleted-nodes/restore', { nodeIds });
    const waiting = batch(f.admin, [first]);
    try {
      await Promise.race([
        reached.promise,
        waiting.then(() => {
          throw new Error('The restore check was not reached');
        }),
      ]);
      const other = await batch(f.editor, [second, first]);
      expect(
        other.json().results.map(({ status }: DeletedNodeResult) => status)
      ).toEqual(['restored', 'restored']);
      resume.resolve();
      const response = await waiting;
      expect(
        response.json().results.map(({ status }: DeletedNodeResult) => status)
      ).toEqual(['unchanged']);
    } finally {
      resume.resolve();
      await waiting;
      gate.mockRestore();
    }
  });

  it('is done once when two people restore it', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    await f.page('Child', top);
    await f.remove(top);
    const results = await Promise.all([
      f.restore(top),
      f.restore(top, f.editor),
    ]);
    expect(results.map(({ body }) => body.status).sort()).toEqual([
      'restored',
      'unchanged',
    ]);
  });
});

describe('who may restore', () => {
  it('is who could edit it there and still can', async () => {
    const f = await createFixture();
    const guest = await createPerson(f.workspaceId, 'guest');
    const page = await f.page('Page');
    const child = await f.page('Child', page);
    await share(page, guest.id, 'editor');
    await share(page, f.outsider.id, 'viewer');
    await f.remove(page);
    await f.collect(page);

    for (const person of [f.viewer, f.outsider]) {
      const refused = await f.post(person, 'deleted-nodes/read', {
        nodeId: page,
      });
      const unknown = await f.post(person, 'deleted-nodes/read', {
        nodeId: generateId(IdType.Page),
      });
      expect(refused.statusCode).toBe(403);
      expect(refused.body).toBe(unknown.body);
      expect((await f.restore(page, person)).status).toBe(403);
    }
    // What is inside belongs to the page that was deleted.
    expect(await f.read(child)).toMatchObject({ id: page });
    expect(await f.read(page, f.editor)).toMatchObject({
      canDeleteForever: false,
    });
    expect(await f.read(page, guest)).toMatchObject({
      canDeleteForever: false,
    });
    expect((await f.purge(page, f.editor)).status).toBe(403);
    expect((await f.restore(page, guest)).body.status).toBe('restored');
  });

  it('is nobody who has left the Space or the workspace since', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    await share(page, f.outsider.id, 'editor');
    await f.remove(page);
    await f.collect(page);
    await sql`UPDATE nodes SET attributes = attributes #-
      ${`{collaborators,${f.editor.id}}`}::text[]
      WHERE id = ${f.spaceId}`.execute(database);
    expect(await f.read(page, f.editor)).toBe(403);

    // Somebody who is added to the workspace again starts without access.
    await database.transaction().execute((trx) =>
      clearMemberAccess(trx, {
        workspaceId: f.workspaceId,
        userId: f.outsider.id,
        actorUserId: f.admin.id,
      })
    );
    expect(await f.read(page, f.outsider)).toBe(403);
    await f.restore(page);
    expect((await snapshot([page])).shares).toEqual([]);
  });

  it('keeps a returning member out of a Space in the trash', async () => {
    const f = await createFixture();
    await f.remove(f.spaceId);
    await f.collect(f.spaceId);
    await database.transaction().execute((trx) =>
      clearMemberAccess(trx, {
        workspaceId: f.workspaceId,
        userId: f.editor.id,
        actorUserId: f.admin.id,
      })
    );
    await f.restore(f.spaceId);
    const space = await fetchNode(f.spaceId);
    expect(space!.attributes).toMatchObject({
      collaborators: { [f.admin.id]: 'admin', [f.viewer.id]: 'viewer' },
    });
    expect(JSON.stringify(space!.attributes)).not.toContain(f.editor.id);
  });

  it('lets who made a row restore it', async () => {
    const f = await createFixture();
    const databaseId = await f.add(
      IdType.Database,
      { type: 'database', name: 'T', parentId: f.spaceId, fields: {} },
      f.spaceId
    );
    const attributes = {
      type: 'record',
      name: 'Row',
      parentId: databaseId,
      databaseId,
      fields: {},
    };
    const row = await f.add(IdType.Record, attributes, f.spaceId, f.viewer.id);
    await f.remove(row, f.viewer);
    expect(await f.read(row, f.viewer)).toMatchObject({
      canDeleteForever: true,
    });
    // It has no place without its database.
    await f.remove(databaseId);
    expect(await f.read(row, f.viewer)).toBe(403);
    await f.restore(databaseId);
    expect((await f.restore(row, f.viewer)).body.status).toBe('restored');
  });
});

describe('the list', () => {
  const list = async (
    f: Awaited<ReturnType<typeof createFixture>>,
    person: Person = f.admin,
    input: object = {}
  ) => {
    const response = await f.post(person, 'deleted-nodes/list', input);
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as DeletedNodeList;
  };
  const names = async (...input: Parameters<typeof list>) =>
    (await list(...input)).items.map((item) => item.name);

  it('shows each person what they can restore, the latest first', async () => {
    const f = await createFixture();
    const guest = await createPerson(f.workspaceId, 'guest');
    const other = await f.space('Other', { [f.outsider.id]: 'admin' });
    const parent = await f.page('Parent');
    const shared = await f.page('Shared', parent);
    const read = await f.page('Only to read', parent);
    const plan = await f.page('100%_plan', parent);
    const foreign = await f.page('Foreign', other, other);
    await share(shared, guest.id, 'editor');
    await share(read, guest.id, 'viewer');
    for (const id of [shared, read, plan]) await f.remove(id);
    await f.remove(foreign, f.outsider);

    expect(await names(f)).toEqual(['100%_plan', 'Only to read', 'Shared']);
    expect(await names(f, f.editor)).toHaveLength(3);
    expect(await names(f, f.viewer)).toEqual([]);
    expect(await names(f, f.outsider)).toEqual(['Foreign']);
    // Nothing about the Space for somebody who only had the page.
    expect((await list(f, guest)).items).toMatchObject([
      { name: 'Shared', spaceName: null, parent: null },
    ]);
    expect((await list(f)).items[0]).toMatchObject({
      spaceName: 'Studio',
      parent: { id: parent, name: 'Parent' },
      deletedBy: f.admin.id,
    });
    expect(await names(f, f.admin, { search: 'SHARED' })).toEqual(['Shared']);
    expect(await names(f, f.admin, { search: '0%_' })).toEqual(['100%_plan']);
    expect(await names(f, f.admin, { search: '%' })).toHaveLength(1);

    // What was in a Space is there again once the Space is.
    await f.remove(f.spaceId);
    expect(await names(f)).toEqual(['Studio']);
    expect(await names(f, f.editor)).toEqual([]);
    expect(await names(f, guest)).toEqual([]);
    await f.restore(f.spaceId);
    expect(await names(f)).toHaveLength(3);

    await f.purge(read);
    await f.restore(shared);
    expect(await names(f)).toEqual(['100%_plan']);
  });

  it('restores many with one request, whatever becomes of each', async () => {
    const f = await createFixture();
    const pages = [];
    for (const name of ['One', 'Two', 'Three']) pages.push(await f.page(name));
    const kept = await f.page('Kept');
    for (const id of pages) await f.remove(id);
    await f.restore(pages[1]!);
    const nodeIds = [pages[0]!, kept, pages[1]!, pages[2]!];
    const response = await f.post(f.admin, 'deleted-nodes/restore', {
      nodeIds,
    });
    expect(response.json().results).toEqual([
      { nodeId: pages[0], status: 'restored', movedTo: null, message: null },
      { nodeId: kept, status: 'failed', movedTo: null, message: NOT_IN_TRASH },
      { nodeId: pages[1], status: 'unchanged', movedTo: null, message: null },
      { nodeId: pages[2], status: 'restored', movedTo: null, message: null },
    ]);
    expect(await names(f)).toEqual([]);

    const tooMany = Array.from({ length: 101 }, () => generateId(IdType.Page));
    for (const nodeIds of [[], tooMany])
      expect(
        (await f.post(f.admin, 'deleted-nodes/restore', { nodeIds })).statusCode
      ).toBe(400);
  });

  it('answers with what is done once the time is up', async () => {
    const run = vi.fn(async () => ({
      status: 'restored' as const,
      movedTo: null,
    }));
    expect(await doEach(['a', 'b', 'c'], run, 0)).toMatchObject([
      { nodeId: 'a', status: 'restored' },
    ]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('finds what something was deleted with', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const inner = await f.page('Inner', top);
    await f.remove(top);
    await f.collect(top);
    expect(await f.read(inner)).toMatchObject({ id: top, name: 'Top' });
    expect(await f.read(inner, f.viewer)).toBe(403);
    expect((await f.restore(inner)).status).toBe(403);
    await f.restore(top);
    expect(await f.read(inner)).toBe(403);
  });

  it('goes on page by page, and says nothing of what is left out', async () => {
    const f = await createFixture();
    const ids: string[] = [];
    for (let index = 0; index < 120; index++)
      ids.push(await f.page(`Page ${index}`));
    // The editor may restore these, as they are in the Space. The guest had
    // two of them, with many others before, between and after.
    const guest = await createPerson(f.workspaceId, 'guest');
    for (const index of [20, 90]) await share(ids[index]!, guest.id, 'editor');
    for (const index of [3, 40, 60, 100])
      await share(ids[index]!, guest.id, 'viewer');
    for (const id of ids) await f.remove(id);

    const seen: string[] = [];
    let cursor: unknown;
    for (let page = 0; page < 3; page++) {
      const result = await list(f, f.admin, { cursor });
      expect(result.items).toHaveLength([50, 50, 20][page]!);
      seen.push(...result.items.map((item) => item.id));
      cursor = result.nextCursor ?? undefined;
      expect(!!cursor).toBe(page < 2);
    }
    expect(seen).toEqual(ids.toReversed());
    const result = await list(f, guest);
    expect(result.items.map((item) => item.id)).toEqual([ids[90], ids[20]]);
    expect(result.nextCursor).toBeNull();
  }, 60_000);

  it('goes on past a whole page that somebody cannot restore', async () => {
    const f = await createFixture();
    const guest = await createPerson(f.workspaceId, 'guest');
    const ids: string[] = [];
    for (let index = 0; index < 110; index++) {
      const id = await f.page(`Page ${index}`);
      await share(id, guest.id, index === 0 ? 'editor' : 'viewer');
      ids.push(id);
    }
    for (const id of ids) await f.remove(id);
    expect(await names(f, guest)).toEqual(['Page 0']);
  }, 60_000);
});

describe('deleting forever', () => {
  const expire = (nodeId: string, days: number) =>
    sql`UPDATE node_deletions
      SET deleted_at = now() - make_interval(days => ${days})
      WHERE node_id = ${nodeId}`.execute(database);
  const scan = () => nodeCleanScanHandler({ type: 'node.clean.scan' });

  it('keeps all of it until its time is over, and nothing after', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    const ids = [top, child];
    await f.write(top, block(child, top, 'a0'));
    await share(child, f.outsider.id, 'viewer');
    const before = await snapshot(ids);
    await f.remove(top);
    await expire(top, 29);
    await scan();
    await cleanupHandler({ type: 'cleanup' });
    await scan();
    expect(await f.read(top)).toMatchObject({ itemCount: 1 });
    await f.restore(top);
    expect(await snapshot(ids)).toEqual(before);

    await f.remove(top);
    await expire(top, 30);
    await scan();
    expect(await leftovers(ids)).toEqual([]);
    expect((await f.restore(top)).status).toBe(403);
    // Its creation can still arrive again, and does not bring it back.
    const { rows } = await sql`SELECT 1 FROM node_tombstones
      WHERE id = any(${ids})`.execute(database);
    expect(rows).toHaveLength(2);
  });

  it('applies a shorter time to what is there already', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    await f.remove(page);
    config.trash.days = 0;
    await scan();
    expect(await leftovers([page])).toEqual([]);
  });

  it('is done on request, and cannot be undone', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    await f.remove(top);
    expect((await f.purge(top)).status).toBe(200);
    expect((await f.restore(top)).status).toBe(403);
    // The job was lost, so the scan does it.
    await scan();
    expect(await leftovers([top, child])).toEqual([]);
  });

  it('takes in what was created below it just as it went', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    await f.remove(top);
    await f.collect(top);
    const late = await f.page('Late', top);
    await scan();
    expect(await fetchNode(late)).toBeNull();
    await f.restore(top);
    expect((await fetchNode(late))!.parent_id).toBe(top);
  });

  it('keeps nothing when the time is 0', async () => {
    config.trash.days = 0;
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    await f.remove(top);
    expect(await f.read(top)).toBe(403);
    await f.collect(top);
    expect(await leftovers([top, child])).toEqual([]);
  });

  it('keeps nothing of a message', async () => {
    const f = await createFixture();
    const channel = await f.add(
      IdType.Channel,
      { type: 'channel', name: 'Talk', parentId: f.spaceId },
      f.spaceId
    );
    const say = () =>
      f.add(
        IdType.Message,
        {
          type: 'message',
          subtype: 'standard',
          parentId: channel,
          content: block('text', channel, 'a0', 'paragraph'),
        },
        f.spaceId
      );
    const taken = await say();
    const kept = await say();
    await f.remove(taken);
    await f.collect(taken);
    expect(await leftovers([taken])).toEqual([]);

    await f.remove(channel);
    await f.collect(channel);
    await f.restore(channel);
    expect(await fetchNode(kept)).not.toBeNull();
  });
});

describe('an edit that arrives after the deletion', () => {
  type Fixture = Awaited<ReturnType<typeof createFixture>>;
  type Change = { id: string; type: string; data: object };
  const createdAt = () => new Date().toISOString();

  /** What a device sends that had the page as it is now, and wrote on. */
  const change = async (nodeId: string, changes: object) => {
    const rows = await database
      .selectFrom('node_updates')
      .select('data')
      .where('node_id', '=', nodeId)
      .execute();
    const ydoc = new YDoc(rows.map(({ data }) => data));
    const attributes = ydoc.getObject<NodeAttributes>();
    const update = ydoc.update(getNodeModel(attributes.type).attributesSchema, {
      ...attributes,
      ...changes,
    } as NodeAttributes);
    return {
      id: generateId(IdType.Mutation),
      createdAt: createdAt(),
      type: 'node.update',
      data: {
        nodeId,
        updateId: generateId(IdType.Update),
        data: encodeState(update!),
        createdAt: createdAt(),
      },
    };
  };
  const rename = (nodeId: string, name: string) => change(nodeId, { name });
  const write = async (documentId: string, blockId: string) => {
    const rows = await database
      .selectFrom('document_updates')
      .select('data')
      .where('document_id', '=', documentId)
      .execute();
    const ydoc = new YDoc(null, documentId);
    for (const { data } of rows) ydoc.applyUpdate(data);
    const content = ydoc.getObject<DocumentContent>();
    const update = ydoc.update(getNodeModel('page').documentSchema!, {
      type: 'rich_text',
      blocks: {
        ...content.blocks,
        ...block(blockId, documentId, 'a5', 'paragraph'),
      },
    } as DocumentContent);
    return {
      id: generateId(IdType.Mutation),
      createdAt: createdAt(),
      type: 'document.update',
      data: {
        documentId,
        updateId: generateId(IdType.Update),
        data: encodeState(update!),
        createdAt: createdAt(),
        form: BODY_FORM,
      },
    };
  };
  const create = (nodeId: string, parentId: string) =>
    buildCreateNodeMutation({
      nodeId,
      attributes: { type: 'page', name: 'New', parentId },
    });
  const send = async (f: Fixture, mutations: Change[], person = f.editor) => {
    const response = await f.post(person, 'mutations', { mutations });
    return (response.json().results as { status: MutationStatus }[]).map(
      ({ status }) => status
    );
  };
  const nameOf = async (id: string) =>
    ((await fetchNode(id))?.attributes as { name: string } | undefined)?.name;
  const { OK, CREATED, FORBIDDEN, NOT_FOUND, INTERNAL_SERVER_ERROR } =
    MutationStatus;

  it('is taken from a Space viewer who could edit there through a share', async () => {
    const f = await createFixture();
    const top = await f.page('Shared');
    const child = await f.page('Child', top);
    await f.write(child, block('first', child, 'a0', 'paragraph'));
    const leaver = await createPerson(f.workspaceId);
    const reader = await createPerson(f.workspaceId);
    const narrow = await createPerson(f.workspaceId);
    const member = await createPerson(f.workspaceId);
    const former = await createPerson(f.workspaceId);
    const setMembers = (people: Person[]) =>
      sql`UPDATE nodes SET attributes = jsonb_set(attributes, '{collaborators}',
        attributes->'collaborators' || ${JSON.stringify(
          Object.fromEntries(people.map(({ id }) => [id, 'viewer']))
        )}::jsonb) WHERE id = ${f.spaceId}`.execute(database);
    await setMembers([leaver, reader, narrow, member, former]);
    for (const [person, role, include_everything] of [
      [f.viewer, 'editor', true],
      [f.outsider, 'editor', true],
      [leaver, 'editor', true],
      [reader, 'viewer', true],
      [narrow, 'editor', false],
    ] as const)
      await database
        .insertInto('page_shares')
        .values({
          page_id: top,
          viewer_id: person.id,
          role,
          include_everything,
        })
        .execute();
    const group = await createGroup(f, [member.id, former.id]);
    await grant(f, group, top, 'editor');
    await database
      .updateTable('workspace_group_grants')
      .set({ include_everything: true })
      .where('group_id', '=', group)
      .execute();

    const edits = new Map<Person, Change[]>();
    for (const person of [
      f.viewer,
      member,
      f.outsider,
      leaver,
      reader,
      narrow,
      former,
    ])
      edits.set(person, [
        await write(child, `by-${person.id}`),
        await rename(child, `By ${person.id}`),
        create(generateId(IdType.Page), child),
      ]);
    await f.remove(top);
    await f.collect(top);
    await sql`UPDATE nodes SET attributes = attributes
      #- ${`{collaborators,${leaver.id}}`}::text[]
      WHERE id = ${f.spaceId}`.execute(database);
    await database
      .deleteFrom('workspace_group_members')
      .where('user_id', '=', former.id)
      .execute();

    const taken = [f.viewer, member];
    for (const [person, changes] of edits)
      expect(await send(f, changes, person)).toEqual(
        taken.includes(person)
          ? [OK, OK, CREATED]
          : [FORBIDDEN, FORBIDDEN, FORBIDDEN]
      );
    expect((await f.restore(top)).body?.status).toBe('restored');
    expect(
      Object.keys(await readBlocks(child)).filter((id) => id.startsWith('by-'))
    ).toEqual(expect.arrayContaining(taken.map(({ id }) => `by-${id}`)));
    expect(
      Object.keys(await readBlocks(child)).filter((id) => id.startsWith('by-'))
    ).toHaveLength(taken.length);
    // Both changed it at once, and one of the two names stays.
    expect(taken.map(({ id }) => `By ${id}`)).toContain(await nameOf(child));
  });

  it('is there once the page is restored, and not before', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    await f.write(top, block('first', top, 'a0', 'paragraph'));
    const edits = [
      await rename(top, 'Renamed'),
      await write(top, 'late'),
      await rename(child, 'Renamed too'),
      // A page that had no text yet.
      await write(child, 'late'),
    ];
    await f.remove(top);
    await f.collect(top);
    expect(await send(f, edits)).toEqual([OK, OK, OK, OK]);
    // The answer was lost, and they are sent again.
    expect(await send(f, edits)).toEqual([OK, OK, OK, OK]);

    expect(await fetchNode(top)).toBeNull();
    expect(await f.syncAll()).toEqual(new Set([f.spaceId]));
    expect(await f.read(top)).toMatchObject({ name: 'Renamed' });

    await f.restore(top);
    expect(await nameOf(top)).toBe('Renamed');
    expect(await nameOf(child)).toBe('Renamed too');
    expect(Object.keys(await readBlocks(top)).sort()).toEqual([
      'first',
      'late',
    ]);
    expect(Object.keys(await readBlocks(child))).toEqual(['late']);
    // Written on, as if it had never been away.
    expect(
      await send(f, [await write(top, 'next'), await rename(top, 'Last')])
    ).toEqual([OK, OK]);
    expect(Object.keys(await readBlocks(top))).toHaveLength(3);
    expect(await nameOf(top)).toBe('Last');
  });

  it('is kept when it was read with others just before the deletion', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    const edits = [await rename(top, 'Renamed'), await rename(child, 'Too')];
    const next = NodesAhead.prototype.next;
    const found: boolean[] = [];
    const ahead = vi
      .spyOn(NodesAhead.prototype, 'next')
      .mockImplementation(async function (this: NodesAhead, nodeId) {
        const node = await next.call(this, nodeId);
        found.push(node !== undefined);
        if (found.length === 1) {
          await f.remove(top);
          await f.collect(top);
        }
        return node;
      });
    const statuses = await send(f, edits).finally(() => ahead.mockRestore());
    expect(statuses).toEqual([OK, OK]);
    expect(found[0]).toBe(true);
    expect(await fetchNode(top)).toBeNull();

    await f.restore(top);
    expect(await nameOf(top)).toBe('Renamed');
    expect(await nameOf(child)).toBe('Too');
  });

  it('keeps what several people wrote', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    await f.write(page, block('first', page, 'a0', 'paragraph'));
    const mine = await write(page, 'mine');
    const theirs = await write(page, 'theirs');
    await f.remove(page);
    const statuses = await Promise.all([
      send(f, [mine]),
      send(f, [theirs], f.admin),
    ]);
    expect(statuses.flat()).toEqual([OK, OK]);
    await f.restore(page);
    expect(Object.keys(await readBlocks(page)).sort()).toEqual([
      'first',
      'mine',
      'theirs',
    ]);
  });

  it('is refused from who could not edit the page', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    await f.write(page, block('first', page, 'a0', 'paragraph'));
    const edits = [
      await rename(page, 'Renamed'),
      await write(page, 'late'),
      create(generateId(IdType.Page), page),
    ];
    await f.remove(page);
    for (const person of [f.viewer, f.outsider])
      expect(await send(f, edits, person)).toEqual([
        FORBIDDEN,
        FORBIDDEN,
        FORBIDDEN,
      ]);
    const elsewhere = await createFixture();
    expect(await send(elsewhere, edits, elsewhere.admin)).toEqual([
      NOT_FOUND,
      NOT_FOUND,
      NOT_FOUND,
    ]);
    await f.restore(page);
    expect(await nameOf(page)).toBe('Page');
    expect(Object.keys(await readBlocks(page))).toEqual(['first']);
  });

  it('is taken for a row on a page shared to edit, while they can see the Space', async () => {
    const f = await createFixture();
    const leaver = await createPerson(f.workspaceId);
    await addToSpace(f.spaceId, leaver.id);
    const top = await f.page('Shared');
    await shareAll(top, f.viewer.id);
    await shareAll(top, leaver.id);
    const table = await f.add(
      IdType.Database,
      { type: 'database', name: 'Table', parentId: top, fields: {} },
      f.spaceId
    );
    const attributes = {
      type: 'record' as const,
      name: 'Row',
      parentId: table,
      databaseId: table,
      fields: {},
    };
    const row = await f.add(IdType.Record, attributes, f.spaceId);
    await f.write(row, block('first', row, 'a0', 'paragraph'));
    const edit = async (name: string) => [
      await rename(row, name),
      await write(row, name),
      buildCreateNodeMutation({
        nodeId: generateId(IdType.Record),
        attributes: { ...attributes, name },
      }),
    ];
    const kept = await edit('kept');
    const refused = await edit('refused');
    await f.remove(top);
    await f.collect(top);
    await removeFromSpace(f.spaceId, leaver.id);

    expect(await send(f, refused, leaver)).toEqual([
      FORBIDDEN,
      FORBIDDEN,
      FORBIDDEN,
    ]);
    expect(await send(f, kept, f.viewer)).toEqual([OK, OK, CREATED]);
    await f.restore(top);
    expect(await nameOf(row)).toBe('kept');
    expect(Object.keys(await readBlocks(row)).sort()).toEqual([
      'first',
      'kept',
    ]);
    expect(await nameOf(kept[2]!.data.nodeId)).toBe('kept');
    expect(await fetchNode(refused[2]!.data.nodeId)).toBeFalsy();
  });

  it('is refused for a row of a database that is closed to them', async () => {
    const f = await createFixture();
    const database = (rootId: string) =>
      f.add(
        IdType.Database,
        { type: 'database', name: 'Table', parentId: rootId, fields: {} },
        rootId
      );
    const open = await database(f.spaceId);
    const closed = await database(
      await f.space('Closed', { [f.admin.id]: 'admin' })
    );
    const attributes = (databaseId: string) => ({
      type: 'record' as const,
      name: 'Row',
      parentId: open,
      databaseId,
      fields: {},
    });
    const row = (databaseId: string) =>
      f.add(IdType.Record, attributes(databaseId), f.spaceId);
    const makeRow = (databaseId: string) =>
      buildCreateNodeMutation({
        nodeId: generateId(IdType.Record),
        attributes: attributes(databaseId),
      });
    const listedThere = await row(closed);
    const listedHere = await row(open);
    const edits = [
      await rename(listedThere, 'Renamed'),
      await change(listedHere, { databaseId: closed }),
      makeRow(closed),
      await rename(listedHere, 'Renamed'),
      makeRow(open),
    ];
    await f.remove(open);
    await f.collect(open);
    expect(await send(f, edits)).toEqual([
      FORBIDDEN,
      FORBIDDEN,
      FORBIDDEN,
      OK,
      CREATED,
    ]);
    await f.restore(open);
    expect(await nameOf(listedThere)).toBe('Row');
    expect(await nameOf(listedHere)).toBe('Renamed');
  });

  it('counts what the person may do in the Space now', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    const edit = await rename(page, 'Renamed');
    const group = await createGroup(f, [f.outsider.id]);
    await grant(f, group, f.spaceId, 'editor');
    await f.remove(page);
    expect(await send(f, [edit], f.outsider)).toEqual([OK]);
  });

  it('is not lost while the rest is still on its way to the trash', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const child = await f.page('Child', top);
    const edits = async (page: string, name: string) => [
      await rename(child, name),
      await write(child, name),
      create(page, child),
    ];
    const [first, second] = [generateId(IdType.Page), generateId(IdType.Page)];
    const beforePage = await edits(first, 'one');
    await f.remove(top);
    expect(await send(f, beforePage)).toEqual([OK, OK, CREATED]);
    await f.collect(top);
    expect(await fetchNode(first)).toBeNull();
    await f.restore(top);
    expect(await nameOf(child)).toBe('one');
    expect(Object.keys(await readBlocks(child))).toEqual(['one']);
    expect((await fetchNode(first))?.parent_id).toBe(child);

    // Nobody has a role below a Space that is gone, so it has to wait.
    const beforeSpace = await edits(second, 'two');
    await f.remove(f.spaceId);
    const wait = INTERNAL_SERVER_ERROR;
    expect(await send(f, beforeSpace)).toEqual([wait, wait, wait]);
    await f.collect(f.spaceId);
    expect(await send(f, beforeSpace)).toEqual([OK, OK, CREATED]);
  });

  it('takes a new page in with what it was made in', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    await f.remove(top);
    await f.collect(top);
    const page = generateId(IdType.Page);
    const inside = generateId(IdType.Page);
    const made = [create(page, top), create(inside, page)];
    expect(await send(f, made)).toEqual([CREATED, CREATED]);
    expect(await send(f, made)).toEqual([OK, OK]);
    expect(await send(f, [await write(inside, 'text')])).toEqual([OK]);
    expect(await fetchNode(page)).toBeNull();
    // So that the device which made them does not go on showing them.
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM node_tombstones
      WHERE id = any(${[page, inside]}) AND root_id = ${f.spaceId}
    `.execute(database);
    expect(rows).toHaveLength(2);

    await f.restore(top);
    expect((await fetchNode(page))?.parent_id).toBe(top);
    expect((await fetchNode(inside))?.parent_id).toBe(page);
    expect(Object.keys(await readBlocks(inside))).toEqual(['text']);
    expect(await f.syncAll()).toEqual(new Set([f.spaceId, top, page, inside]));
  });

  it('goes with the page when that is deleted forever', async () => {
    const f = await createFixture();
    const top = await f.page('Top');
    const edits = [await rename(top, 'Renamed'), await write(top, 'late')];
    const page = generateId(IdType.Page);
    await f.remove(top);
    expect(await send(f, [...edits, create(page, top)])).toEqual([
      OK,
      OK,
      CREATED,
    ]);
    const later = [
      await rename(top, 'Again'),
      await write(top, 'again'),
      create(generateId(IdType.Page), top),
    ];
    expect((await f.purge(top)).status).toBe(200);
    // From when that was asked for, and not only once it is done.
    expect(await send(f, later)).toEqual([NOT_FOUND, NOT_FOUND, NOT_FOUND]);
    await f.collect(top);
    expect(await send(f, later)).toEqual([NOT_FOUND, NOT_FOUND, NOT_FOUND]);
    expect(await leftovers([top, page])).toEqual([]);
  });

  it('is taken in once when somebody restores the page meanwhile', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    await f.write(page, block('first', page, 'a0', 'paragraph'));
    for (let round = 0; round < 10; round++) {
      const edit = await write(page, `round${round}`);
      await f.remove(page);
      const [[status], restored] = await Promise.all([
        send(f, [edit]),
        f.restore(page),
      ]);
      expect(restored.body.status).toBe('restored');
      if (status !== OK) {
        expect(status).toBe(INTERNAL_SERVER_ERROR);
        expect(await send(f, [edit])).toEqual([OK]);
      }
      expect(Object.keys(await readBlocks(page))).toHaveLength(round + 2);
    }
    expect(await f.syncAll()).toEqual(new Set([f.spaceId, page]));
  });

  it('comes back with its Space', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    const edits = [await rename(page, 'Renamed'), await write(page, 'late')];
    await f.remove(f.spaceId);
    await f.collect(f.spaceId);
    expect(await send(f, edits)).toEqual([OK, OK]);
    expect(await send(f, [await rename(page, 'No')], f.viewer)).toEqual([
      FORBIDDEN,
    ]);
    await f.restore(f.spaceId);
    expect(await nameOf(page)).toBe('Renamed');
    expect(Object.keys(await readBlocks(page))).toEqual(['late']);
  });

  it('is taken in where chat is turned off, but not in a channel', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    const channel = await f.add(
      IdType.Channel,
      { type: 'channel', name: 'Talk', parentId: f.spaceId },
      f.spaceId
    );
    const edits = [
      await rename(page, 'Renamed'),
      await write(page, 'late'),
      create(generateId(IdType.Page), page),
    ];
    const talk = await rename(channel, 'Renamed');
    await f.remove(page);
    await f.remove(channel);
    const { enabled } = config.chat;
    config.chat.enabled = false;
    try {
      expect(await send(f, edits)).toEqual([OK, OK, CREATED]);
      expect((await send(f, [talk]))[0]).not.toBe(OK);
    } finally {
      config.chat.enabled = enabled;
    }
  });

  it('finds nothing where nothing is kept', async () => {
    config.trash.days = 0;
    const f = await createFixture();
    const page = await f.page('Page');
    const edits = [await rename(page, 'Renamed'), await write(page, 'late')];
    await f.remove(page);
    expect(await send(f, edits)).toEqual([NOT_FOUND, NOT_FOUND]);
  });
});

describe('files', () => {
  const upload = async (
    f: Awaited<ReturnType<typeof createFixture>>,
    parentId: string,
    body: string,
    between?: () => Promise<void>,
    person = f.admin,
    status = 200
  ) => {
    const fileId = await createFileNode({
      workspaceId: f.workspaceId,
      userId: person.id,
      parentId,
      rootId: f.spaceId,
      size: body.length,
    });
    const started = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${f.workspaceId}/files/${fileId}/tus`,
      headers: {
        ...person.headers,
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(body.length),
      },
    });
    expect(started.statusCode, started.body).toBe(201);
    const { pathname } = new URL(started.headers.location!, 'http://test');
    await between?.();
    const response = await app.inject({
      method: 'PATCH',
      url: pathname,
      headers: {
        ...person.headers,
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
      },
      payload: body,
    });
    expect(response.statusCode, response.body).toBe(status);
    return fileId;
  };
  const download = (
    f: Awaited<ReturnType<typeof createFixture>>,
    fileId: string
  ) =>
    app.inject({
      method: 'GET',
      url: `/client/v1/workspaces/${f.workspaceId}/files/${fileId}`,
      headers: f.admin.headers,
    });

  it('are sent to the end when they are deleted meanwhile', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    const fileId = await upload(f, page, 'whole', async () => {
      await f.remove(page);
      await f.collect(page);
    });
    expect((await download(f, fileId)).statusCode).toBe(400);
    const other = await app.inject({
      method: 'HEAD',
      url: `/client/v1/workspaces/${f.workspaceId}/files/${fileId}/tus`,
      headers: { ...f.editor.headers, 'Tus-Resumable': '1.0.0' },
    });
    expect(other.statusCode).toBe(403);

    await f.restore(page);
    expect((await fetchNode(fileId))?.attributes).toMatchObject({ status: 1 });
    expect((await download(f, fileId)).body).toBe('whole');
  });

  it('are sent to the end on a page shared to edit, while the sender can see the Space', async () => {
    const f = await createFixture();
    const leaver = await createPerson(f.workspaceId);
    await addToSpace(f.spaceId, leaver.id);
    const kept = await f.page('Kept');
    const refused = await f.page('Refused');
    await shareAll(kept, f.viewer.id);
    await shareAll(refused, leaver.id);
    const remove = async (page: string) => {
      await f.remove(page);
      await f.collect(page);
    };
    const whole = await upload(f, kept, 'whole', () => remove(kept), f.viewer);
    const unsent = await upload(
      f,
      refused,
      'unsent',
      async () => {
        await remove(refused);
        await removeFromSpace(f.spaceId, leaver.id);
      },
      leaver,
      403
    );

    await f.restore(kept);
    await f.restore(refused);
    expect((await download(f, whole)).body).toBe('whole');
    expect((await fetchNode(unsent))?.attributes).toMatchObject({ status: 0 });
  });

  it('stay stored but closed until they are restored', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    const alone = await upload(f, page, 'alone');
    const inside = await upload(f, page, 'inside');
    expect((await download(f, alone)).body).toBe('alone');

    const measure = async () =>
      (await readStorageUse(database, {} as never)).trash!;
    const used = await measure();
    await f.remove(alone);
    await f.remove(page);
    await f.collect(page);
    for (const id of [alone, inside])
      expect((await download(f, id)).statusCode).toBeGreaterThanOrEqual(400);
    await cleanupHandler({ type: 'cleanup' });

    expect(await measure()).toEqual({
      files: used.files + 2,
      bytes: used.bytes + 'aloneinside'.length,
    });
    expect(await f.read(alone)).toBe(403);
    await f.restore(page);
    expect((await download(f, inside)).body).toBe('inside');
    await f.restore(alone);
    expect((await download(f, alone)).body).toBe('alone');
  });

  it('leave the storage when they are deleted forever', async () => {
    const f = await createFixture();
    const page = await f.page('Page');
    const file = await upload(f, page, 'gone');
    const { path } = await database
      .selectFrom('uploads')
      .select('path')
      .where('file_id', '=', file)
      .executeTakeFirstOrThrow();
    await f.remove(file);
    (await storage.download(path)).stream.destroy();
    await f.purge(file);
    await f.collect(file);
    expect(await leftovers([file])).toEqual([]);
    await expect(storage.download(path)).rejects.toThrow();
  });
});

it.each([5, 3333, 253413])(
  'stays whole when all of it happens at once (%i)',
  async (start) => {
    const f = await createFixture();
    const other = await f.space('Other', { [f.admin.id]: 'admin' });
    // A fixed order of choices, so that a failure can be repeated.
    let seed = start;
    const pick = <Item>(items: readonly Item[]) => {
      seed = (seed * 48271) % 2147483647;
      return items[seed % items.length]!;
    };
    const pages: string[] = [];
    for (let index = 0; index < 14; index++)
      pages.push(
        await f.page(`P${index}`, index < 3 ? f.spaceId : pick(pages))
      );
    await f.write(pages[0]!, block(pages[3]!, pages[0]!, 'a0'));

    const refusals = [200, 403, 409];
    const act = async () => {
      const nodeId = pick(pages);
      const action = pick([
        'delete',
        'delete',
        'restore',
        'restore',
        'clean',
        'scan',
        'add',
        'move',
      ]);
      if (action === 'delete') await f.remove(nodeId);
      else if (action === 'clean') await f.collect(nodeId);
      else if (action === 'scan')
        await nodeCleanScanHandler({ type: 'node.clean.scan' });
      else if (action === 'restore')
        expect(refusals).toContain((await f.restore(nodeId)).status);
      else if (action === 'add') {
        const added = generateId(IdType.Page);
        const response = await f.post(f.admin, 'mutations', {
          mutations: [
            buildCreateNodeMutation({
              nodeId: added,
              attributes: { type: 'page', name: 'New', parentId: nodeId },
            }),
          ],
        });
        expect(response.statusCode).toBe(200);
        if (response.json().results[0].status === MutationStatus.OK)
          pages.push(added);
      } else {
        const node = await fetchNode(nodeId);
        if (!node) return;
        const candidate = {
          nodeId,
          originalParentId: node.parent_id!,
          parentId: pick([f.spaceId, other]),
        };
        const preview = await f.post(f.admin, 'space-moves/preview', candidate);
        expect(refusals).toContain(preview.statusCode);
        const { approval } = preview.json();
        if (!approval) return;
        const applied = await f.post(f.admin, 'space-moves/apply', {
          candidate,
          shares: 'keep',
          approval,
        });
        expect(refusals).toContain(applied.statusCode);
      }
    };
    for (let round = 0; round < 25; round++)
      await Promise.all(Array.from({ length: 6 }, act));
    await nodeCleanScanHandler({ type: 'node.clean.scan' });

    const all = await sql<{ id: string }>`
    SELECT DISTINCT node_id AS id FROM node_updates
    WHERE workspace_id = ${f.workspaceId}`.execute(database);
    const count = async (query: ReturnType<typeof sql>) =>
      (await query.execute(database)).rows;
    // Every node is in one of the two places.
    expect(
      await count(sql`
      SELECT u.id FROM unnest(${all.rows.map((row) => row.id)}::varchar[]) u(id)
      WHERE (SELECT count(*) FROM nodes WHERE id = u.id)
        + (SELECT count(*) FROM deleted_nodes WHERE id = u.id) <> 1`)
    ).toEqual([]);
    // What is there has its parent and its path. What is not has its tombstone.
    expect(
      await count(sql`
      SELECT id FROM nodes n WHERE workspace_id = ${f.workspaceId} AND (
        (parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM nodes p
          WHERE p.id = n.parent_id AND p.root_id = n.root_id))
        OR NOT EXISTS (SELECT 1 FROM node_paths
          WHERE ancestor_id = n.root_id AND descendant_id = n.id)
        OR EXISTS (SELECT 1 FROM node_tombstones t
          WHERE t.id = n.id AND t.root_id = n.root_id)
        OR EXISTS (SELECT 1 FROM node_updates
          WHERE node_id = n.id AND root_id <> n.root_id))`)
    ).toEqual([]);
    expect(
      await count(sql`
      SELECT id FROM deleted_nodes d WHERE workspace_id = ${f.workspaceId} AND (
        NOT EXISTS (SELECT 1 FROM node_tombstones t
          WHERE t.id = d.id AND t.root_id = d.root_id)
        OR (id <> deletion_id AND NOT EXISTS (SELECT 1 FROM deleted_nodes p
          WHERE p.id = d.parent_id AND p.deletion_id = d.deletion_id))
        OR EXISTS (SELECT 1 FROM node_updates
          WHERE node_id = d.id AND root_id <> d.deletion_id))`)
    ).toEqual([]);

    // With the Spaces there, all of it can be brought back, from the top.
    for (;;) {
      const { rows } = await sql<{ id: string }>`
      SELECT node_id AS id FROM node_deletions
      WHERE workspace_id = ${f.workspaceId} AND restored_at IS NULL
      ORDER BY deleted_at DESC LIMIT 1`.execute(database);
      if (rows.length === 0) break;
      expect(await f.restore(rows[0]!.id)).toMatchObject({ status: 200 });
    }
    expect(
      new Set([...(await f.syncAll()), ...(await f.syncAll(other))])
    ).toEqual(new Set(all.rows.map((row) => row.id)));
  },
  120_000
);

it('tells the apps for how long it keeps things', async () => {
  const read = async () =>
    (await app.inject({ url: '/config' })).json().trashDays;
  expect(await read()).toBe(30);
  config.trash.days = 0;
  expect(await read()).toBeUndefined();
});

it('keeps every column of a node', async () => {
  const columns = async (table: string) =>
    (
      await sql<{ name: string }>`
        SELECT column_name AS name FROM information_schema.columns
        WHERE table_name = ${table} AND table_schema = current_schema()
          AND is_generated = 'NEVER'`.execute(database)
    ).rows.map((row) => row.name);
  // Add a new column of nodes to deleted_nodes and to nodeColumns.
  expect(await columns('deleted_nodes')).toEqual(
    expect.arrayContaining(await columns('nodes'))
  );
  expect(await columns('nodes')).toHaveLength(9);
});
