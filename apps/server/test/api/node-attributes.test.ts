import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  extractNodeRole,
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  type NodeAttributes,
  type NodeRole,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import {
  createNode,
  fetchNode,
  fetchNodeTree,
  fetchNodeUpdates,
  mapNode,
} from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();

beforeAll(async () => {
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const roles = ['admin', 'editor', 'viewer'] as const;
type Member = (typeof roles)[number];

const setup = async () => {
  const owner = await createAccount();
  const workspace = await createWorkspace({ createdBy: owner.id });
  const join = async () => {
    const account = await createAccount();
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'collaborator',
    });
    const { token } = await createDevice({ accountId: account.id });
    return { id: user.id, headers: buildAuthHeader(token) };
  };
  const outsider = await join();
  const members = {
    admin: await join(),
    editor: await join(),
    viewer: await join(),
  };

  // Stands for a node that is already stored, whatever its attributes hold.
  const store = async (
    idType: IdType,
    attributes: Record<string, unknown>,
    rootId?: string
  ) => {
    const nodeId = generateId(idType);
    const created = await createNode({
      nodeId,
      rootId: rootId ?? nodeId,
      workspaceId: workspace.id,
      userId: members.admin.id,
      attributes: attributes as NodeAttributes,
    });
    expect(created).toBe(true);
    return nodeId;
  };
  const spaceId = await store(IdType.Space, {
    type: 'space',
    name: 'Space',
    visibility: 'private',
    collaborators: Object.fromEntries(
      roles.map((role) => [members[role].id, role])
    ),
  });
  const storePage = (extra: Record<string, unknown> = {}) =>
    store(
      IdType.Page,
      { type: 'page', name: 'Page', parentId: spaceId, ...extra },
      spaceId
    );

  const send = async (member: Member, mutation: unknown) => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/mutations`,
      headers: members[member].headers,
      payload: { mutations: [mutation] },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { results: { status: number }[] };
    return body.results[0]!.status;
  };
  const create = (
    member: Member,
    idType: IdType,
    attributes: Record<string, unknown>
  ) => {
    const nodeId = generateId(idType);
    return send(
      member,
      buildCreateNodeMutation({
        nodeId,
        attributes: attributes as NodeAttributes,
      })
    );
  };
  const update = async (
    member: Member,
    nodeId: string,
    change: (attributes: Record<string, unknown>) => Record<string, unknown>
  ) => {
    const ydoc = new YDoc(
      (await fetchNodeUpdates(nodeId)).map((row) => row.data)
    );
    const next = change(ydoc.getObject<Record<string, unknown>>());
    const data = ydoc.update(
      getNodeModel(next.type as NodeAttributes['type']).attributesSchema,
      next
    );
    expect(data).not.toBeNull();
    const createdAt = new Date().toISOString();
    return send(member, {
      id: generateId(IdType.Mutation),
      createdAt,
      type: 'node.update',
      data: {
        nodeId,
        updateId: generateId(IdType.Update),
        createdAt,
        data: encodeState(data!),
      },
    });
  };
  const read = async (nodeId: string) =>
    (await fetchNode(nodeId))?.attributes as unknown as Record<string, unknown>;
  const roleOn = async (nodeId: string, member: Member) =>
    extractNodeRole(
      (await fetchNodeTree(nodeId)).map(mapNode),
      members[member].id
    );

  return {
    create,
    members,
    outsider,
    read,
    roleOn,
    send,
    spaceId,
    store,
    storePage,
    update,
    workspaceId: workspace.id,
  };
};

describe('collaborators', () => {
  it('rejects collaborator IDs outside the workspace', async () => {
    const { create, members, read, spaceId, update } = await setup();
    const foreignOwner = await createAccount();
    const foreignWorkspace = await createWorkspace({
      createdBy: foreignOwner.id,
    });
    const foreignUser = await createUser({
      workspaceId: foreignWorkspace.id,
      account: foreignOwner,
      role: 'collaborator',
    });

    expect(
      await update('admin', spaceId, (attributes) => ({
        ...attributes,
        collaborators: {
          ...(attributes.collaborators as Record<string, NodeRole>),
          [foreignUser.id]: 'viewer',
        },
      }))
    ).toBe(MutationStatus.FORBIDDEN);
    expect((await read(spaceId)).collaborators).not.toHaveProperty(
      foreignUser.id
    );

    expect(
      await create('admin', IdType.Space, {
        type: 'space',
        name: 'Invalid share',
        visibility: 'private',
        collaborators: {
          [members.admin.id]: 'admin',
          [foreignUser.id]: 'viewer',
        },
      })
    ).toBe(MutationStatus.FORBIDDEN);
  });

  it('does not mutate a node or parent in another workspace', async () => {
    const { create, members, read, send, update } = await setup();
    const foreignOwner = await createAccount();
    const foreignWorkspace = await createWorkspace({
      createdBy: foreignOwner.id,
    });
    const foreignUser = await createUser({
      workspaceId: foreignWorkspace.id,
      account: foreignOwner,
      role: 'collaborator',
    });
    const foreignSpaceId = generateId(IdType.Space);
    expect(
      await createNode({
        nodeId: foreignSpaceId,
        rootId: foreignSpaceId,
        workspaceId: foreignWorkspace.id,
        userId: foreignUser.id,
        attributes: {
          type: 'space',
          name: 'Foreign space',
          visibility: 'private',
          collaborators: { [members.admin.id]: 'admin' },
        },
      })
    ).toBe(true);

    expect(
      await create('admin', IdType.Page, {
        type: 'page',
        name: 'Wrong parent',
        parentId: foreignSpaceId,
      })
    ).toBe(MutationStatus.NOT_FOUND);
    expect(
      await update('admin', foreignSpaceId, (attributes) => ({
        ...attributes,
        name: 'Changed',
      }))
    ).toBe(MutationStatus.NOT_FOUND);
    expect(
      await send('admin', {
        id: generateId(IdType.Mutation),
        type: 'node.delete',
        createdAt: new Date().toISOString(),
        data: {
          nodeId: foreignSpaceId,
          rootId: foreignSpaceId,
          deletedAt: new Date().toISOString(),
        },
      })
    ).toBe(MutationStatus.NOT_FOUND);
    expect((await read(foreignSpaceId)).name).toBe('Foreign space');
  });

  it('are kept on a space by its admin', async () => {
    const { members, roleOn, spaceId, update } = await setup();
    const share = (attributes: Record<string, unknown>) => ({
      ...attributes,
      collaborators: {
        ...(attributes.collaborators as Record<string, NodeRole>),
        [members.viewer.id]: 'editor',
      },
    });

    expect(await update('editor', spaceId, share)).toBe(
      MutationStatus.FORBIDDEN
    );
    expect(await roleOn(spaceId, 'viewer')).toBe('viewer');
    expect(await update('admin', spaceId, share)).toBe(MutationStatus.OK);
    expect(await roleOn(spaceId, 'viewer')).toBe('editor');
  });

  it('are not taken on the nodes inside a space', async () => {
    const { create, members, read, spaceId, storePage, update, workspaceId } =
      await setup();
    const collaborators = { [members.editor.id]: 'admin' };

    for (const [idType, attributes] of [
      [IdType.Page, { type: 'page', name: 'Page' }],
      [IdType.Folder, { type: 'folder', name: 'Folder' }],
      [IdType.Database, { type: 'database', name: 'Database', fields: {} }],
    ] as const) {
      const child = { ...attributes, parentId: spaceId };
      expect(await create('editor', idType, { ...child, collaborators })).toBe(
        MutationStatus.FORBIDDEN
      );
      expect(await create('editor', idType, child)).toBe(
        MutationStatus.CREATED
      );
    }

    const pageId = await storePage();
    expect(
      await update('editor', pageId, (attributes) => ({
        ...attributes,
        name: 'Renamed',
        collaborators,
      }))
    ).toBe(MutationStatus.FORBIDDEN);
    expect(await read(pageId)).toEqual({
      type: 'page',
      name: 'Page',
      parentId: spaceId,
    });
    const rows = await database
      .selectFrom('collaborations')
      .select('node_id')
      .where('workspace_id', '=', workspaceId)
      .where('node_id', '!=', spaceId)
      .execute();
    expect(rows).toEqual([]);
  });

  it('that a page already carries give no role and do not stop an edit', async () => {
    const { members, read, roleOn, storePage, update } = await setup();
    const collaborators = {
      [members.viewer.id]: 'admin',
      [members.admin.id]: 'viewer',
    };
    const pageId = await storePage({ collaborators });

    for (const role of roles) expect(await roleOn(pageId, role)).toBe(role);
    const rename = (name: string) => (attributes: Record<string, unknown>) => ({
      ...attributes,
      name,
    });
    expect(await update('viewer', pageId, rename('By viewer'))).toBe(
      MutationStatus.FORBIDDEN
    );
    expect(await update('editor', pageId, rename('By editor'))).toBe(
      MutationStatus.OK
    );
    expect(await read(pageId)).toMatchObject({
      name: 'By editor',
      collaborators,
    });

    expect(
      await update('editor', pageId, (attributes) => ({
        ...attributes,
        collaborators: { ...collaborators, [members.editor.id]: 'admin' },
      }))
    ).toBe(MutationStatus.FORBIDDEN);
    expect(
      await update('editor', pageId, ({ collaborators: _, ...rest }) => rest)
    ).toBe(MutationStatus.OK);
    expect(await read(pageId)).not.toHaveProperty('collaborators');
  });
});

it('opens nothing for a collaboration that is stored on a page', async () => {
  const { members, outsider, spaceId, storePage, workspaceId } = await setup();
  const pageId = await storePage({ collaborators: { [outsider.id]: 'admin' } });
  await database
    .insertInto('collaborations')
    .values({
      collaborator_id: outsider.id,
      node_id: pageId,
      workspace_id: workspaceId,
      role: 'admin',
      created_at: new Date(),
      created_by: members.admin.id,
    })
    .execute();

  const base = `/client/v1/workspaces/${workspaceId}`;
  const readAs = async ({ headers }: typeof outsider) => {
    const states = await app.inject({
      method: 'POST',
      url: `${base}/node-states`,
      headers,
      payload: { ids: [pageId] },
    });
    const missed = await app.inject({
      method: 'POST',
      url: `${base}/node-catch-up`,
      headers,
      payload: { nodes: [{ id: pageId, after: '0' }] },
    });
    const browsed = await app.inject({
      url: `${base}/browse/${pageId}`,
      headers,
    });
    const roots = await app.inject({ url: `${base}/root-headers`, headers });
    return {
      states: states.body.includes(pageId),
      missed: missed.body.includes(pageId),
      browsed: browsed.statusCode,
      roots: [spaceId, pageId].filter((id) => roots.body.includes(id)),
    };
  };

  expect(await readAs(members.viewer)).toEqual({
    states: true,
    missed: true,
    browsed: 200,
    roots: [spaceId],
  });
  expect(await readAs(outsider)).toEqual({
    states: false,
    missed: false,
    browsed: 404,
    roots: [],
  });

  // A stream may be asked for under the page, but updates belong to the space.
  const updates = await database
    .selectFrom('node_updates')
    .select('root_id')
    .where('node_id', '=', pageId)
    .execute();
  expect(updates).toEqual([{ root_id: spaceId }]);
});

it('keeps the type a node was created with', async () => {
  const { read, spaceId, storePage, update } = await setup();
  const pageId = await storePage();
  expect(
    await update('editor', pageId, () => ({
      type: 'folder',
      name: 'Folder',
      parentId: spaceId,
    }))
  ).toBe(MutationStatus.FORBIDDEN);
  expect(await read(pageId)).toMatchObject({ type: 'page', name: 'Page' });
});

it('takes the identity and the creator of a node from its row', async () => {
  const { members, spaceId, storePage } = await setup();
  const pageId = await storePage({
    id: 'other',
    rootId: 'other',
    createdBy: members.editor.id,
  });
  expect(mapNode((await fetchNode(pageId))!)).toMatchObject({
    id: pageId,
    rootId: spaceId,
    parentId: spaceId,
    createdBy: members.admin.id,
    name: 'Page',
  });
});

describe('a publication', () => {
  it('is not set by an edit or a new node', async () => {
    const { create, read, spaceId, store, storePage, update } = await setup();
    const publish = (attributes: Record<string, unknown>) => ({
      ...attributes,
      publicationId: 'publication',
    });
    const pageId = await storePage();
    const folderId = await store(
      IdType.Folder,
      { type: 'folder', name: 'Folder', parentId: spaceId },
      spaceId
    );

    for (const nodeId of [pageId, folderId]) {
      for (const member of ['editor', 'admin'] as const)
        expect(await update(member, nodeId, publish)).toBe(
          MutationStatus.FORBIDDEN
        );
      expect(await read(nodeId)).not.toHaveProperty('publicationId');
      expect(
        await update('editor', nodeId, (attributes) => ({
          ...attributes,
          name: 'Renamed',
        }))
      ).toBe(MutationStatus.OK);
    }
    expect(
      await create(
        'editor',
        IdType.Folder,
        publish({ type: 'folder', name: 'Folder', parentId: spaceId })
      )
    ).toBe(MutationStatus.FORBIDDEN);
  });

  it('stays read-only once an approved version carries it', async () => {
    const { storePage, update } = await setup();
    const pageId = await storePage({ publicationId: 'publication' });
    expect(
      await update('admin', pageId, (attributes) => ({
        ...attributes,
        name: 'Renamed',
      }))
    ).toBe(MutationStatus.FORBIDDEN);
    expect(
      await update('admin', pageId, ({ publicationId: _, ...rest }) => rest)
    ).toBe(MutationStatus.FORBIDDEN);
  });
});

it('creates a space or a chat only as a root', async () => {
  const { create, members, spaceId } = await setup();
  const space = {
    type: 'space',
    name: 'Space',
    visibility: 'private',
    collaborators: { [members.editor.id]: 'admin' },
  };
  const chat = {
    type: 'chat',
    collaborators: {
      [members.editor.id]: 'editor',
      [members.admin.id]: 'editor',
    },
  };

  for (const [idType, attributes] of [
    [IdType.Space, space],
    [IdType.Chat, chat],
  ] as const) {
    expect(
      await create('editor', idType, { ...attributes, parentId: spaceId })
    ).toBe(MutationStatus.FORBIDDEN);
    expect(
      await create('editor', idType, { ...attributes, parentId: null })
    ).toBe(MutationStatus.CREATED);
  }
});
