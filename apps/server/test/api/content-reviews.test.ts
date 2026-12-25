import { afterAll, expect, it } from 'vitest';

import {
  generateId,
  getNodeModel,
  IdType,
  type DocumentContent,
  type NodeAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import { createNode, fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';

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
  const action = (i: number, body: unknown) =>
    app.inject({ method: 'POST', url, headers: headers[i], payload: body });
  return { ws, users, headers, source, target, nodeId, url, action };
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
