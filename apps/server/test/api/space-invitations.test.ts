import { afterAll, expect, it } from 'vitest';

import {
  BODY_FORM,
  generateId,
  IdType,
  MutationStatus,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { createDocument } from '@colanode/server/lib/documents';
import { updateNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

it('joins invitees as guests, grants only the invited Space and applies the chosen role', async () => {
  const [owner, reader, editor, outsider] = await Promise.all([
    createAccount(),
    createAccount(),
    createAccount(),
    createAccount(),
  ]);
  const workspace = await createWorkspace({ createdBy: owner.id });
  const admin = await createUser({
    account: owner,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const [adminHeaders, readerHeaders, editorHeaders, outsiderHeaders] =
    await Promise.all(
      [owner, reader, editor, outsider].map(async ({ id }) =>
        buildAuthHeader((await createDevice({ accountId: id })).token)
      )
    );
  const fixture = { workspaceId: workspace.id, userId: admin.id };
  const spaceId = await createSpaceNode({ ...fixture, name: 'Partner Space' });
  const privateSpaceId = await createSpaceNode({
    ...fixture,
    name: 'Internal Space',
  });
  const pageId = await createPageNode({
    ...fixture,
    rootId: spaceId,
    parentId: spaceId,
  });
  const privatePageId = await createPageNode({
    ...fixture,
    rootId: privateSpaceId,
    parentId: privateSpaceId,
  });

  const base = `/client/v1/workspaces/${workspace.id}`;
  const inviteUrl = `${base}/space-invitations/${spaceId}`;
  const invite = async (email: string, role: 'viewer' | 'editor') => {
    const response = await app.inject({
      method: 'POST',
      url: inviteUrl,
      headers: adminHeaders,
      payload: { email, role },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ type: 'invited' | 'shared'; token?: string }>();
  };
  const accept = (headers: Record<string, string>, token: string) =>
    app.inject({
      method: 'POST',
      url: '/client/v1/workspaces/space-invitations/accept',
      headers,
      payload: { token },
    });

  const canceled = await invite(reader.email, 'viewer');
  expect(
    await database
      .selectFrom('users')
      .select('id')
      .where('workspace_id', '=', workspace.id)
      .where('account_id', '=', reader.id)
      .executeTakeFirst()
  ).toBeUndefined();
  expect(
    (
      await app.inject({
        url: `${base}/browse/${spaceId}`,
        headers: readerHeaders,
      })
    ).statusCode
  ).toBe(403);
  expect((await accept(outsiderHeaders!, canceled.token!)).statusCode).toBe(
    404
  );
  const pending = await app.inject({ url: inviteUrl, headers: adminHeaders });
  expect(pending.json()).toEqual({
    invitations: [
      {
        email: reader.email.toLowerCase(),
        role: 'viewer',
        expiresAt: expect.any(String),
      },
    ],
  });
  expect(
    (
      await app.inject({
        method: 'DELETE',
        url: inviteUrl,
        headers: adminHeaders,
        payload: { email: reader.email },
      })
    ).statusCode
  ).toBe(200);
  expect((await accept(readerHeaders!, canceled.token!)).statusCode).toBe(404);

  const viewerInvitation = await invite(reader.email.toUpperCase(), 'viewer');
  const editorInvitation = await invite(editor.email, 'editor');
  for (const { token, headers, accountId, role } of [
    {
      token: viewerInvitation.token!,
      headers: readerHeaders!,
      accountId: reader.id,
      role: 'viewer',
    },
    {
      token: editorInvitation.token!,
      headers: editorHeaders!,
      accountId: editor.id,
      role: 'editor',
    },
  ] as const) {
    const response = await accept(headers, token);
    expect(response.statusCode).toBe(200);
    const membership = await database
      .selectFrom('users')
      .select(['id', 'role'])
      .where('workspace_id', '=', workspace.id)
      .where('account_id', '=', accountId)
      .executeTakeFirstOrThrow();
    expect(membership.role).toBe('guest');
    expect(response.json()).toEqual({
      workspaceId: workspace.id,
      spaceId,
      userId: membership.id,
    });
    expect((await accept(headers, token)).statusCode).toBe(404);

    const roots = await app.inject({ url: `${base}/root-headers`, headers });
    expect(roots.statusCode).toBe(200);
    expect(roots.json().items).toEqual([
      { id: spaceId, kind: 'space', name: 'Partner Space' },
    ]);
    expect(
      await database
        .selectFrom('collaborations')
        .select(['node_id', 'role'])
        .where('collaborator_id', '=', membership.id)
        .where('deleted_at', 'is', null)
        .execute()
    ).toEqual([{ node_id: spaceId, role }]);
    expect(
      (await app.inject({ url: `${base}/browse/${pageId}`, headers }))
        .statusCode
    ).toBe(200);
    expect(
      (await app.inject({ url: `${base}/browse/${privateSpaceId}`, headers }))
        .statusCode
    ).toBe(404);
    expect(
      (await app.inject({ url: `${base}/browse/${privatePageId}`, headers }))
        .statusCode
    ).toBe(404);
    expect((await app.inject({ url: inviteUrl, headers })).statusCode).toBe(
      404
    );
    expect(
      await database
        .selectFrom('workspace_group_members')
        .select('user_id')
        .where('user_id', '=', membership.id)
        .execute()
    ).toEqual([]);
  }

  const blockId = generateId(IdType.Block);
  const body = (text: string) => ({
    type: 'rich_text' as const,
    blocks: {
      [blockId]: {
        id: blockId,
        parentId: pageId,
        type: 'paragraph' as const,
        index: 'a0',
        content: [{ type: 'text' as const, text }],
      },
    },
  });
  expect(
    await createDocument({
      ...fixture,
      nodeId: pageId,
      content: body('Before'),
    })
  ).toBeTruthy();
  const storedUpdates = await database
    .selectFrom('document_updates')
    .select('data')
    .where('document_id', '=', pageId)
    .execute();
  for (const [headers, label, status] of [
    [readerHeaders!, 'Viewer write', MutationStatus.FORBIDDEN],
    [editorHeaders!, 'Editor write', MutationStatus.OK],
  ] as const) {
    const ydoc = new YDoc(storedUpdates.map(({ data }) => data));
    const delta = ydoc.update(richTextContentSchema, body(label));
    const createdAt = new Date().toISOString();
    expect(delta).not.toBeNull();
    const response = await app.inject({
      method: 'POST',
      url: `${base}/mutations`,
      headers,
      payload: {
        mutations: [
          {
            id: generateId(IdType.Mutation),
            createdAt,
            type: 'document.update',
            data: {
              documentId: pageId,
              updateId: generateId(IdType.Update),
              createdAt,
              data: encodeState(delta!),
              form: BODY_FORM,
            },
          },
        ],
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().results[0].status).toBe(status);
  }
  const saved = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow();
  expect(saved.content).toEqual(body('Editor write'));

  expect(await invite(editor.email, 'viewer')).toEqual({ type: 'shared' });
  const retained = await database
    .selectFrom('collaborations')
    .innerJoin('users', 'users.id', 'collaborations.collaborator_id')
    .select([
      'collaborations.role as space_role',
      'users.role as workspace_role',
    ])
    .where('users.account_id', '=', editor.id)
    .where('collaborations.node_id', '=', spaceId)
    .executeTakeFirstOrThrow();
  expect(retained).toEqual({ space_role: 'editor', workspace_role: 'guest' });
  expect(
    (await app.inject({ url: inviteUrl, headers: adminHeaders })).json()
  ).toEqual({ invitations: [] });
});

it('rechecks the inviter’s Space permissions at acceptance', async () => {
  const [owner, guest] = await Promise.all([createAccount(), createAccount()]);
  const workspace = await createWorkspace({ createdBy: owner.id });
  const admin = await createUser({
    account: owner,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const fixture = { workspaceId: workspace.id, userId: admin.id };
  const spaceId = await createSpaceNode(fixture);
  const [adminDevice, guestDevice] = await Promise.all([
    createDevice({ accountId: owner.id }),
    createDevice({ accountId: guest.id }),
  ]);
  const response = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${workspace.id}/space-invitations/${spaceId}`,
    headers: buildAuthHeader(adminDevice.token),
    payload: { email: guest.email, role: 'editor' },
  });
  expect(response.statusCode).toBe(200);
  expect(
    await updateNode({
      ...fixture,
      nodeId: spaceId,
      updater: (attributes) =>
        attributes.type === 'space'
          ? { ...attributes, collaborators: { [admin.id]: 'viewer' } }
          : null,
    })
  ).toBe(true);
  const claim = await app.inject({
    method: 'POST',
    url: '/client/v1/workspaces/space-invitations/accept',
    headers: buildAuthHeader(guestDevice.token),
    payload: { token: response.json().token },
  });
  expect(claim.statusCode).toBe(404);
  expect(
    await database
      .selectFrom('users')
      .select('id')
      .where('workspace_id', '=', workspace.id)
      .where('account_id', '=', guest.id)
      .executeTakeFirst()
  ).toBeUndefined();
});
