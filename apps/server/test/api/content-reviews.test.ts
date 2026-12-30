import { sql } from 'kysely';
import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  type DocumentContent,
  type NodeAttributes,
  type NodeRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { workspaceCleanHandler } from '@colanode/server/jobs/workspace-clean';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import {
  createNode,
  deleteNodeFromMutation,
  fetchNodeTree,
  mapNode,
  updateNode,
} from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());
const content = (id: string, text: string): DocumentContent => ({
  type: 'rich_text',
  blocks: {
    block: {
      id: 'block',
      parentId: id,
      index: 'a0',
      type: 'paragraph',
      content: [{ type: 'text', text }],
    },
  },
});

async function fixture(record = false, groupOnly = false) {
  const accounts = await Promise.all([
    createAccount(),
    createAccount(),
    createAccount(),
  ]);
  const ws = await createWorkspace({ createdBy: accounts[0]!.id });
  const users = await Promise.all(
    accounts.map((account, i) =>
      createUser({
        workspaceId: ws.id,
        account,
        role: i === 0 ? 'owner' : 'collaborator',
      })
    )
  );
  const headers = await Promise.all(
    accounts.map(async (account) =>
      buildAuthHeader((await createDevice({ accountId: account.id })).token)
    )
  );
  const source = generateId(IdType.Space),
    target = generateId(IdType.Space);
  const make = async (id: string, rootId: string, attributes: NodeAttributes) =>
    expect(
      await createNode({
        nodeId: id,
        rootId,
        attributes,
        userId: users[0]!.id,
        workspaceId: ws.id,
      })
    ).toBe(true);
  await make(source, source, {
    type: 'space',
    name: 'Production',
    visibility: 'private',
    collaborators: {
      [users[0]!.id]: 'admin',
      ...(!groupOnly ? { [users[1]!.id]: 'editor' as const } : {}),
    },
  });
  await make(target, target, {
    type: 'space',
    name: 'Published',
    visibility: 'private',
    collaborators: {
      [users[0]!.id]: 'admin',
      ...(!groupOnly ? { [users[1]!.id]: 'editor' as const } : {}),
      [users[2]!.id]: 'viewer',
    },
  });
  let parent = source;
  if (record) {
    parent = generateId(IdType.Database);
    await make(parent, source, {
      type: 'database',
      name: 'Tasks',
      parentId: source,
      fields: { memo: { id: 'memo', type: 'text', name: 'Memo', index: 'a0' } },
    });
  }
  const nodeId = generateId(record ? IdType.Record : IdType.Page);
  await make(
    nodeId,
    source,
    record
      ? {
          type: 'record',
          name: 'Approved record',
          parentId: parent,
          databaseId: parent,
          fields: { memo: { type: 'string', value: 'Approved field' } },
        }
      : { type: 'page', name: 'Approved page', parentId: parent }
  );
  await createDocument({
    nodeId,
    userId: users[1]!.id,
    workspaceId: ws.id,
    content: content(nodeId, 'Reviewed body'),
  });
  const url = `/client/v1/workspaces/${ws.id}/content-reviews/${nodeId}`;
  const list = (i: number) =>
    app.inject({ method: 'GET', url, headers: headers[i] });
  const action = (i: number, body: unknown) =>
    app.inject({ method: 'POST', url, headers: headers[i], payload: body });
  /** Approves the current draft, and publishes it if asked to. */
  const approve = async (publish: boolean, targetSpaceId = target) => {
    const submitted = await action(1, { action: 'submit', targetSpaceId });
    expect(submitted.statusCode, submitted.body).toBe(200);
    const reviewId: string = submitted.json().reviews[0].id;
    let last = await action(0, { action: 'approve', reviewId });
    if (publish) last = await action(1, { action: 'publish', reviewId });
    expect(last.statusCode, last.body).toBe(200);
    const publishedNodeId: string | null =
      last.json().reviews[0].publishedNodeId;
    return { reviewId, publishedNodeId };
  };
  /** Deletes as a device does, then does the work that this leaves behind. */
  const remove = async (id: string) => {
    const user = users[0]!;
    const job = vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
    const status = await deleteNodeFromMutation(
      {
        id: ws.id,
        status: ws.status,
        user: { id: user.id, accountId: user.account_id, role: user.role },
      },
      { nodeId: id, rootId: id, deletedAt: new Date().toISOString() }
    );
    expect(status).toBe(MutationStatus.OK);
    const input = job.mock.calls[0]![0];
    job.mockRestore();
    if (input.type !== 'node.clean') throw new Error('Nothing was cleaned.');
    await nodeCleanHandler(input);
  };
  /** Changes what the editor may do in a Space. Null takes them out of it. */
  const setRole = async (spaceId: string, role: NodeRole | null) => {
    const updated = await updateNode({
      nodeId: spaceId,
      userId: users[0]!.id,
      workspaceId: ws.id,
      updater: (attributes) => {
        if (attributes.type !== 'space') return null;
        const { [users[1]!.id]: _, ...others } = attributes.collaborators;
        return {
          ...attributes,
          collaborators: role ? { ...others, [users[1]!.id]: role } : others,
        };
      },
    });
    expect(updated).toBe(true);
  };
  const stored = () =>
    database
      .selectFrom('content_reviews')
      .selectAll()
      .where('workspace_id', '=', ws.id)
      .orderBy('version')
      .execute();
  return {
    ws,
    users,
    headers,
    source,
    target,
    nodeId,
    url,
    action,
    list,
    make,
    approve,
    remove,
    setRole,
    stored,
  };
}

it('allows group-only editors to submit and publish, and checks group revocation on the next request', async () => {
  const f = await fixture(false, true);
  const manage = (payload: unknown) =>
    app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${f.ws.id}/groups/manage`,
      headers: f.headers[0],
      payload,
    });
  const created = await manage({
    action: 'create',
    name: 'Group-only authors',
  });
  expect(created.statusCode).toBe(200);
  const groupId = created.json().groupId;
  expect(
    (
      await manage({
        action: 'member.add',
        groupId,
        targetUserId: f.users[1]!.id,
      })
    ).statusCode
  ).toBe(200);
  for (const targetId of [f.source, f.target]) {
    expect(
      (await manage({ action: 'grant.set', groupId, targetId, role: 'editor' }))
        .statusCode
    ).toBe(200);
  }
  const submitted = await f.action(1, {
    action: 'submit',
    targetSpaceId: f.target,
  });
  expect(submitted.statusCode).toBe(200);
  const review = submitted.json().reviews[0];
  expect(
    (await f.action(1, { action: 'approve', reviewId: review.id })).statusCode
  ).toBe(403);
  expect(
    (await f.action(0, { action: 'approve', reviewId: review.id })).statusCode
  ).toBe(200);
  expect(
    (
      await manage({
        action: 'member.remove',
        groupId,
        targetUserId: f.users[1]!.id,
      })
    ).statusCode
  ).toBe(200);
  expect(
    (await f.action(1, { action: 'publish', reviewId: review.id })).statusCode
  ).toBe(404);
  expect(
    (
      await manage({
        action: 'member.add',
        groupId,
        targetUserId: f.users[1]!.id,
      })
    ).statusCode
  ).toBe(200);
  const published = await f.action(1, {
    action: 'publish',
    reviewId: review.id,
  });
  expect(published.statusCode).toBe(200);
  const id = published.json().reviews[0].publishedNodeId;
  const model = getNodeModel('page');
  const tree = (await fetchNodeTree(id)).map(mapNode);
  expect(
    model.canUpdateAttributes({
      node: tree.at(-1)!,
      tree,
      user: {
        id: f.users[1]!.id,
        workspaceId: f.ws.id,
        accountId: '',
        role: 'collaborator',
        groupRoles: { [f.target]: 'editor' },
      },
    })
  ).toBe(false);
});

it('freezes a submitted page, requires admin approval, publishes only the approved version, and makes retry idempotent', async () => {
  const f = await fixture();
  const submitted = await f.action(1, {
    action: 'submit',
    targetSpaceId: f.target,
  });
  expect(submitted.statusCode).toBe(200);
  const review = submitted.json().reviews[0];
  expect(review.preview).toContain('Reviewed body');
  expect(
    (await f.action(1, { action: 'publish', reviewId: review.id })).statusCode
  ).toBe(409);
  expect(
    (await f.action(1, { action: 'approve', reviewId: review.id })).statusCode
  ).toBe(403);
  expect(
    (await app.inject({ method: 'GET', url: f.url, headers: f.headers[2] }))
      .statusCode
  ).toBe(404);
  await updateDocument({
    documentId: f.nodeId,
    workspaceId: f.ws.id,
    userId: f.users[1]!.id,
    updater: () => content(f.nodeId, 'Unreviewed later draft'),
  });
  expect(
    (
      await f.action(0, {
        action: 'approve',
        reviewId: review.id,
        comment: 'Looks good',
      })
    ).statusCode
  ).toBe(200);
  const published = await f.action(1, {
    action: 'publish',
    reviewId: review.id,
  });
  expect(published.statusCode).toBe(200);
  const id = published.json().reviews[0].publishedNodeId;
  const stored = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(JSON.stringify(stored.content)).toContain('Reviewed body');
  expect(JSON.stringify(stored.content)).not.toContain(
    'Unreviewed later draft'
  );
  expect(
    (await f.action(1, { action: 'publish', reviewId: review.id })).json()
      .reviews[0].publishedNodeId
  ).toBe(id);
  expect(
    await updateDocument({
      documentId: id,
      workspaceId: f.ws.id,
      userId: f.users[0]!.id,
      updater: () => content(id, 'Bypass'),
    })
  ).toBeNull();
  const tree = (await fetchNodeTree(id)).map(mapNode),
    node = tree.at(-1)!;
  const user = {
    id: f.users[0]!.id,
    accountId: f.users[0]!.account_id,
    workspaceId: f.ws.id,
    role: 'owner' as const,
  };
  expect(getNodeModel(node.type).canUpdateDocument({ user, node, tree })).toBe(
    false
  );
  expect(
    getNodeModel(node.type).canUpdateAttributes({
      user,
      node,
      tree,
      attributes: { ...node, name: 'Bypass' },
    })
  ).toBe(false);
  const reader = await app.inject({
    method: 'GET',
    url: `/client/v1/workspaces/${f.ws.id}/page-shares/${id}`,
    headers: f.headers[2],
  });
  expect(reader.statusCode).toBe(200);
  expect(JSON.stringify(reader.json())).toContain('Reviewed body');
});

it('reads the saved column tree back from an approved copy', async () => {
  const f = await fixture();
  const columns: DocumentContent = {
    type: 'rich_text',
    blocks: {
      layout: { id: 'layout', type: 'columnList', parentId: f.nodeId, index: 'a0' },
      left: {
        id: 'left', type: 'column', parentId: 'layout', index: 'a0',
        attrs: { width: 0.5 },
      },
      right: {
        id: 'right', type: 'column', parentId: 'layout', index: 'a1',
        attrs: { width: 1.5 },
      },
      intro: {
        id: 'intro', type: 'heading2', parentId: 'left', index: 'a0',
        content: [{ type: 'text', text: 'Left heading' }],
      },
      body: {
        id: 'body', type: 'paragraph', parentId: 'right', index: 'a0',
        content: [{ type: 'text', text: 'Right body' }],
      },
    },
  };
  expect(await updateDocument({
    documentId: f.nodeId,
    workspaceId: f.ws.id,
    userId: f.users[1]!.id,
    updater: () => columns,
  })).not.toBeNull();
  const submitted = await f.action(1, { action: 'submit', targetSpaceId: f.target });
  expect(submitted.statusCode).toBe(200);
  const reviewId = submitted.json().reviews[0].id;
  expect((await f.action(0, { action: 'approve', reviewId })).statusCode).toBe(200);
  const published = await f.action(1, { action: 'publish', reviewId });
  expect(published.statusCode).toBe(200);
  const id = published.json().reviews[0].publishedNodeId;
  const reader = await app.inject({
    method: 'GET',
    url: `/client/v1/workspaces/${f.ws.id}/page-shares/${id}`,
    headers: f.headers[2],
  });
  expect(reader.statusCode).toBe(200);
  const stored = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(stored.content).toEqual({
    ...columns,
    blocks: { ...columns.blocks, layout: { ...columns.blocks.layout, parentId: id } },
  });
});

it('keeps changes-requested versions immutable and requires a new review before publishing', async () => {
  const f = await fixture();
  let response = await f.action(1, {
    action: 'submit',
    targetSpaceId: f.target,
  });
  const first = response.json().reviews[0];
  expect(
    (
      await f.action(0, {
        action: 'request_changes',
        reviewId: first.id,
        comment: 'Revise the ending',
      })
    ).statusCode
  ).toBe(200);
  expect(
    (await f.action(0, { action: 'approve', reviewId: first.id })).statusCode
  ).toBe(409);
  expect(
    (await f.action(0, { action: 'publish', reviewId: first.id })).statusCode
  ).toBe(409);
  response = await f.action(1, { action: 'submit', targetSpaceId: f.target });
  expect(response.json().reviews.map((r) => r.version)).toEqual([2, 1]);
  expect(response.json().reviews[1].status).toBe('changes_requested');
});

it('publishes a database record with its approved field definitions and body', async () => {
  const f = await fixture(true);
  const submitted = await f.action(1, {
    action: 'submit',
    targetSpaceId: f.target,
  });
  expect(submitted.statusCode).toBe(200);
  const review = submitted.json().reviews[0];
  expect(review.preview).toContain('Memo: Approved field');
  await f.action(0, { action: 'approve', reviewId: review.id });
  const published = await f.action(1, {
    action: 'publish',
    reviewId: review.id,
  });
  expect(published.statusCode).toBe(200);
  const id = published.json().reviews[0].publishedNodeId;
  const tree = (await fetchNodeTree(id)).map(mapNode);
  const row = tree.at(-1)!;
  expect(row.type).toBe('record');
  if (row.type !== 'record') return;
  expect(row.fields.memo?.value).toBe('Approved field');
  expect(row.publicationId).toBe(review.id);
  const db = tree.at(-2)!;
  expect(db.type).toBe('database');
  if (db.type === 'database') {
    expect(db.fields.memo?.name).toBe('Memo');
    expect(db.publicationId).toBe(review.id);
  }
});

it('rejects same-Space publication, unreadable destinations, and embedded files without silently dropping them', async () => {
  const f = await fixture();
  expect(
    (await f.action(1, { action: 'submit', targetSpaceId: f.source }))
      .statusCode
  ).toBe(400);
  expect(
    (await f.action(1, { action: 'submit', targetSpaceId: 'not-visible' }))
      .statusCode
  ).toBe(403);
  await updateDocument({
    documentId: f.nodeId,
    workspaceId: f.ws.id,
    userId: f.users[1]!.id,
    updater: () => ({
      type: 'rich_text',
      blocks: {
        file: {
          id: 'file',
          parentId: f.nodeId,
          index: 'a0',
          type: 'file',
          attrs: { id: 'private-file' },
        },
      },
    }),
  });
  const rejected = await f.action(1, {
    action: 'submit',
    targetSpaceId: f.target,
  });
  expect(rejected.statusCode).toBe(400);
  expect(rejected.json().message).toContain('text content only');
  expect(
    (
      await app.inject({ method: 'GET', url: f.url, headers: f.headers[1] })
    ).json().reviews
  ).toEqual([]);
});

it('lets any admin of the draft decide, also on their own version, and no one else', async () => {
  const f = await fixture();
  const submit = async () =>
    (await f.action(1, { action: 'submit', targetSpaceId: f.target })).json()
      .reviews[0].id;
  const approve = async (i: number, reviewId: string) =>
    (await f.action(i, { action: 'approve', reviewId })).statusCode;
  expect(await approve(1, await submit())).toBe(403);
  await f.setRole(f.source, 'admin');
  expect(await approve(1, await submit())).toBe(200);
  expect((await f.list(1)).json().reviews[0]).toMatchObject({
    status: 'approved',
    submittedBy: f.users[1]!.name,
    decidedBy: f.users[1]!.name,
  });
});

describe('a destination that is no longer available', () => {
  it('lists the other versions, and says nothing about where that one went', async () => {
    const f = await fixture();
    const hidden = await f.approve(true);
    const other = generateId(IdType.Space);
    await f.make(other, other, {
      type: 'space',
      name: 'Second destination',
      visibility: 'private',
      collaborators: {
        [f.users[0]!.id]: 'admin',
        [f.users[1]!.id]: 'editor',
      },
    });
    await f.approve(false, other);
    await f.setRole(f.target, null);

    const response = await f.list(1);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().reviews).toMatchObject([
      {
        version: 2,
        status: 'approved',
        targetSpaceId: other,
        targetSpaceName: 'Second destination',
        canPublish: true,
      },
      {
        version: 1,
        status: 'published',
        preview: expect.stringContaining('Reviewed body'),
        targetSpaceId: null,
        targetSpaceName: null,
        canPublish: false,
        publishedNodeId: null,
      },
    ]);
    for (const secret of [f.target, 'Published', hidden.publishedNodeId!])
      expect(response.body).not.toContain(secret);

    // Someone who can open it still sees all of it.
    expect((await f.list(0)).json().reviews[1]).toMatchObject({
      targetSpaceId: f.target,
      targetSpaceName: 'Published',
      canPublish: true,
      publishedNodeId: hidden.publishedNodeId,
    });
  });

  it('refuses to publish there, as before', async () => {
    const f = await fixture();
    const { reviewId } = await f.approve(false);
    for (const role of ['viewer', null] as const) {
      await f.setRole(f.target, role);
      expect((await f.list(1)).json().reviews[0]).toMatchObject({
        status: 'approved',
        targetSpaceName: role ? 'Published' : null,
        canPublish: false,
      });
      expect(
        (await f.action(1, { action: 'publish', reviewId })).statusCode
      ).toBe(403);
    }
    await f.setRole(f.target, 'editor');
    expect(
      (await f.action(1, { action: 'publish', reviewId })).statusCode
    ).toBe(200);
  });

  it('keeps the versions after the Space is deleted, and never publishes them to a new one with its id', async () => {
    const f = await fixture();
    await f.approve(true);
    const { reviewId } = await f.approve(false);
    await f.remove(f.target);
    const unavailable = {
      targetSpaceId: null,
      targetSpaceName: null,
      canPublish: false,
      publishedNodeId: null,
    };
    const check = async () => {
      const response = await f.list(0);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().reviews).toMatchObject([
        { version: 2, status: 'approved', ...unavailable },
        { version: 1, status: 'published', ...unavailable },
      ]);
      expect(
        (await f.action(0, { action: 'publish', reviewId })).statusCode
      ).toBe(403);
    };
    await check();
    await f.make(f.target, f.target, {
      type: 'space',
      name: 'Made later',
      visibility: 'private',
      collaborators: { [f.users[0]!.id]: 'admin' },
    });
    await check();
  });
});

describe('the record of an approval', () => {
  it.each(['page', 'record', 'Space'] as const)(
    'outlives the deleted draft while its published copy is there (%s)',
    async (deleted) => {
      const f = await fixture(deleted === 'record');
      const { reviewId, publishedNodeId } = await f.approve(true);
      await f.approve(false);
      await f.remove(deleted === 'Space' ? f.source : f.nodeId);

      // The version that was never published was only a copy of the draft.
      expect(await f.stored()).toMatchObject([
        {
          id: reviewId,
          status: 'published',
          submitted_by: f.users[1]!.id,
          decided_by: f.users[0]!.id,
          decided_at: expect.any(Date),
          published_node_id: publishedNodeId,
          source_deleted_at: expect.any(Date),
          target_deleted_at: null,
        },
      ]);
      expect((await fetchNodeTree(publishedNodeId!)).at(-1)?.id).toBe(
        publishedNodeId
      );
      for (const i of [0, 1, 2]) expect((await f.list(i)).statusCode).toBe(404);

      await f.remove(f.target);
      expect(await f.stored()).toEqual([]);
    }
  );

  it('is not handed to a new page with the id of the deleted draft', async () => {
    const f = await fixture();
    const { reviewId } = await f.approve(true);
    await f.remove(f.nodeId);
    const own = generateId(IdType.Space);
    await f.make(own, own, {
      type: 'space',
      name: 'Own Space',
      visibility: 'private',
      collaborators: { [f.users[2]!.id]: 'admin' },
    });
    await f.make(f.nodeId, own, {
      type: 'page',
      name: 'Made later',
      parentId: own,
    });
    const response = await f.list(2);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().reviews).toEqual([]);
    for (const action of ['approve', 'publish'])
      expect((await f.action(2, { action, reviewId })).statusCode).toBe(404);
  });

  it('is removed with the workspace', async () => {
    const f = await fixture();
    await f.approve(true);
    await f.approve(false);
    await f.remove(f.nodeId);
    expect(await f.stored()).toHaveLength(1);
    await database.deleteFrom('workspaces').where('id', '=', f.ws.id).execute();
    expect(await f.stored()).toEqual([]);
    await workspaceCleanHandler({
      type: 'workspace.clean',
      workspaceId: f.ws.id,
    });
    expect(await f.stored()).toEqual([]);
  });

  it('is kept when the draft is deleted while the version is being published', async () => {
    const f = await fixture();
    const { reviewId } = await f.approve(false);
    // Publishing holds the version until the copy is saved.
    let removed: Promise<void> | undefined;
    const copy = generateId(IdType.Page);
    await database.transaction().execute(async (trx) => {
      await trx
        .selectFrom('content_reviews')
        .select('id')
        .where('id', '=', reviewId)
        .forUpdate()
        .execute();
      removed = f.remove(f.nodeId);
      await vi.waitFor(async () => {
        const waiting = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE '%delete from "nodes"%'
        `.execute(database);
        expect(waiting.rows[0]!.n).toBeGreaterThan(0);
      });
      await trx
        .insertInto('nodes')
        .values({
          id: copy,
          root_id: f.target,
          workspace_id: f.ws.id,
          attributes: JSON.stringify({
            type: 'page',
            name: 'Approved page · v1',
            parentId: f.target,
            publicationId: reviewId,
          }),
          revision: 1,
          created_at: new Date(),
          created_by: f.users[1]!.id,
        })
        .execute();
      await trx
        .updateTable('content_reviews')
        .set({ status: 'published', published_node_id: copy })
        .where('id', '=', reviewId)
        .execute();
    });
    await removed;
    expect(await f.stored()).toMatchObject([
      { id: reviewId, status: 'published', published_node_id: copy },
    ]);
  });
});
