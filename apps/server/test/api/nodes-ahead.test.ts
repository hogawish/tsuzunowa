import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import {
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  type NodeAttributes,
  type RecordAttributes,
  type SpaceAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import {
  adaptLateAttributes,
  createNode,
  fetchNodeTree,
  updateNode,
} from '@colanode/server/lib/nodes';
import { NodesAhead } from '@colanode/server/lib/nodes-ahead';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const chat = config.chat.enabled;
beforeAll(async () => {
  await app.ready();
});
afterEach(() => {
  vi.restoreAllMocks();
  config.chat.enabled = chat;
});
afterAll(() => app.close());

const setUp = async (count: number, inside?: NodeAttributes['type']) => {
  const account = await createAccount();
  const otherAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const scope = { workspaceId: workspace.id };
  const owner = await createUser({ ...scope, account, role: 'owner' });
  const person = await createUser({
    ...scope,
    account: otherAccount,
    role: 'collaborator',
  });
  const { token } = await createDevice({ accountId: otherAccount.id });
  const { token: ownerToken } = await createDevice({ accountId: account.id });
  const add = async (
    type: IdType,
    attributes: NodeAttributes,
    rootId?: string
  ) => {
    const nodeId = generateId(type);
    const input = { ...scope, userId: owner.id, nodeId, attributes };
    expect(await createNode({ ...input, rootId: rootId ?? nodeId })).toBe(true);
    return nodeId;
  };
  const spaceId = await add(IdType.Space, {
    type: 'space',
    name: 'Studio',
    visibility: 'private',
    collaborators: { [owner.id]: 'admin', [person.id]: 'editor' },
  });
  let parentId = spaceId;
  if (inside === 'channel')
    parentId = await add(
      IdType.Channel,
      { type: 'channel', name: 'Talk', parentId: spaceId },
      spaceId
    );
  const databaseId = await add(
    IdType.Database,
    { type: 'database', name: 'Orders', parentId, fields: {} },
    spaceId
  );
  const rowIds: string[] = [];
  for (let n = 0; n < count; n++)
    rowIds.push(
      await add(
        IdType.Record,
        {
          type: 'record',
          name: `Row ${n}`,
          parentId: databaseId,
          databaseId,
          fields: {},
        },
        spaceId
      )
    );

  const change = async (nodeId: string, value: object) => {
    const doc = new YDoc();
    for (const { data } of await updatesOf(nodeId)) doc.applyUpdate(data);
    const attributes = doc.getObject<RecordAttributes>();
    const data = doc.update(getNodeModel(attributes.type).attributesSchema, {
      ...attributes,
      ...value,
    } as NodeAttributes)!;
    const createdAt = new Date().toISOString();
    return {
      id: generateId(IdType.Mutation),
      createdAt,
      type: 'node.update',
      data: {
        nodeId,
        updateId: generateId(IdType.Update),
        createdAt,
        data: encodeState(data),
      },
    };
  };
  const rename = (nodeId: string, name: string) => change(nodeId, { name });
  const send = async (mutations: object[]) => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/mutations`,
      headers: buildAuthHeader(token),
      payload: { mutations },
    });
    expect(response.statusCode).toBe(200);
    return response
      .json<{ results: { status: number }[] }>()
      .results.map(({ status }) => status);
  };
  const setRole = (role: 'editor' | 'viewer' | null) =>
    updateNode({
      ...scope,
      userId: owner.id,
      nodeId: spaceId,
      updater: (attributes) => {
        const space = attributes as SpaceAttributes;
        if (role) space.collaborators[person.id] = role;
        else delete space.collaborators[person.id];
        return space;
      },
    });
  const manageGroup = async (payload: object) => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/groups/manage`,
      headers: buildAuthHeader(ownerToken),
      payload,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ groupId: string }>();
  };
  return {
    scope,
    owner,
    person,
    spaceId,
    databaseId,
    rowIds,
    add,
    change,
    rename,
    send,
    setRole,
    manageGroup,
  };
};

const updatesOf = (nodeId: string) =>
  database
    .selectFrom('node_updates')
    .select(['id', 'data'])
    .where('node_id', '=', nodeId)
    .execute();

const nameOf = async (nodeId: string) => {
  const { attributes } = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  const doc = new YDoc();
  for (const { data } of await updatesOf(nodeId)) doc.applyUpdate(data);
  // What devices build from the updates and what the server answers with.
  expect(doc.getObject()).toEqual(attributes);
  return (attributes as RecordAttributes).name;
};

/** Does something once the nodes are read, before the first is written. */
const afterReading = (act?: () => Promise<unknown>) => {
  const next = NodesAhead.prototype.next;
  const found: boolean[] = [];
  vi.spyOn(NodesAhead.prototype, 'next').mockImplementation(async function (
    this: NodesAhead,
    nodeId
  ) {
    const node = await next.call(this, nodeId);
    if (!found.length) await act?.();
    found.push(node !== undefined);
    return node;
  });
  return found;
};

it('saves the rows of a request that were read together', async () => {
  const { rowIds, rename, send } = await setUp(60);
  const mutations = await Promise.all(
    rowIds.map((id, n) => rename(id, `New ${n}`))
  );
  const found = afterReading();
  expect(await send(mutations)).toEqual(rowIds.map(() => MutationStatus.OK));
  expect(found).toEqual(rowIds.map(() => true));
  expect(await Promise.all(rowIds.map(nameOf))).toEqual(
    rowIds.map((_, n) => `New ${n}`)
  );

  // Sent again, as the answer got lost.
  expect(await send(mutations)).toEqual(rowIds.map(() => MutationStatus.OK));
  expect(await updatesOf(rowIds[0]!)).toHaveLength(2);
});

it.each(['viewer', null] as const)(
  'refuses rows when the person became %s after they were read',
  async (role) => {
    const { rowIds, rename, send, setRole } = await setUp(3);
    const mutations = await Promise.all(rowIds.map((id) => rename(id, 'No')));
    const found = afterReading(() => setRole(role));
    expect(await send(mutations)).toEqual(
      rowIds.map(() => MutationStatus.FORBIDDEN)
    );
    expect(found).toEqual([true, true, true]);
    expect(await nameOf(rowIds[2]!)).toBe('Row 2');
    expect(await updatesOf(rowIds[2]!)).toHaveLength(1);
  }
);

it('refuses nothing on what was read before the person got access', async () => {
  const { rowIds, rename, send, setRole } = await setUp(2);
  await setRole('viewer');
  const mutations = await Promise.all(rowIds.map((id) => rename(id, 'Yes')));
  afterReading(() => setRole('editor'));
  expect(await send(mutations)).toEqual([MutationStatus.OK, MutationStatus.OK]);
  expect(await nameOf(rowIds[1]!)).toBe('Yes');
});

it('keeps what others change after the rows were read', async () => {
  const { scope, owner, databaseId, rowIds, rename, send } = await setUp(3);
  const mutations = await Promise.all(rowIds.map((id) => rename(id, 'Mine')));
  afterReading(async () => {
    await updateNode({
      ...scope,
      userId: owner.id,
      nodeId: rowIds[1]!,
      updater: (attributes) => ({
        ...(attributes as RecordAttributes),
        fields: { note: { type: 'text', value: 'Theirs' } },
      }),
    });
    await database.deleteFrom('nodes').where('id', '=', rowIds[2]!).execute();
  });
  expect(await send(mutations)).toEqual([
    MutationStatus.OK,
    MutationStatus.OK,
    MutationStatus.NOT_FOUND,
  ]);
  expect(await nameOf(rowIds[1]!)).toBe('Mine');
  const row = await database
    .selectFrom('nodes')
    .select(['attributes', 'parent_id'])
    .where('id', '=', rowIds[1]!)
    .executeTakeFirstOrThrow();
  expect(row.parent_id).toBe(databaseId);
  expect(row.attributes).toMatchObject({
    fields: { note: { value: 'Theirs' } },
  });
});

it('saves each row on its own when they cannot be read together', async () => {
  const { rowIds, rename, send } = await setUp(52);
  const mutations = await Promise.all(rowIds.map((id) => rename(id, 'New')));
  const read = vi
    .spyOn(
      NodesAhead.prototype as unknown as { read: () => Promise<never> },
      'read'
    )
    .mockRejectedValue(new Error('The database is gone'));
  expect(await send(mutations)).toEqual(rowIds.map(() => MutationStatus.OK));
  expect(read).toHaveBeenCalledTimes(2);
  expect(await nameOf(rowIds[0]!)).toBe('New');
  expect(await updatesOf(rowIds[50]!)).toHaveLength(2);
});

it('stops within 50 rows when the person has left the group', async () => {
  const { person, spaceId, rowIds, rename, send, setRole, manageGroup } =
    await setUp(52);
  const { groupId } = await manageGroup({
    action: 'create',
    name: 'Crew',
    description: '',
  });
  const member = { groupId, targetUserId: person.id };
  await manageGroup({ action: 'member.add', ...member });
  await manageGroup({
    action: 'grant.set',
    groupId,
    targetId: spaceId,
    role: 'editor',
  });
  await setRole(null);
  const mutations = await Promise.all(rowIds.map((id) => rename(id, 'New')));
  afterReading(() => manageGroup({ action: 'member.remove', ...member }));
  const statuses = await send(mutations);
  expect(statuses.slice(50)).toEqual([
    MutationStatus.FORBIDDEN,
    MutationStatus.FORBIDDEN,
  ]);
  expect(await nameOf(rowIds[51]!)).toBe('Row 51');
});

it('refuses only what is outside of the page that was given', async () => {
  const f = await setUp(2);
  await f.setRole('viewer');
  const given = await f.add(
    IdType.Page,
    { type: 'page', name: 'Given', parentId: f.spaceId },
    f.spaceId
  );
  const databaseId = await f.add(
    IdType.Database,
    { type: 'database', name: 'Below', parentId: given, fields: {} },
    f.spaceId
  );
  const below: string[] = [];
  for (let n = 0; n < 52; n++)
    below.push(
      await f.add(
        IdType.Record,
        {
          type: 'record',
          name: `Below ${n}`,
          parentId: databaseId,
          databaseId,
          fields: {},
        },
        f.spaceId
      )
    );
  await database
    .insertInto('page_shares')
    .values({
      page_id: given,
      viewer_id: f.person.id,
      role: 'editor',
      include_everything: true,
    })
    .execute();

  const named = below.pop()!;
  const mutations = await Promise.all(below.map((id) => f.rename(id, 'New')));
  // One is not below the page, and one would be listed where it may not be.
  mutations.splice(1, 0, await f.rename(f.rowIds[0]!, 'No'));
  mutations.splice(
    3,
    0,
    await f.change(named, { name: 'No', databaseId: f.databaseId })
  );
  mutations.push(await f.rename(f.rowIds[1]!, 'No'));
  const found = afterReading();
  expect(await f.send(mutations)).toEqual(
    mutations.map((_, n) =>
      [1, 3, mutations.length - 1].includes(n)
        ? MutationStatus.FORBIDDEN
        : MutationStatus.OK
    )
  );
  expect(found).toEqual(mutations.map(() => true));
  expect(new Set(await Promise.all(below.map(nameOf)))).toEqual(
    new Set(['New'])
  );
  for (const id of [...f.rowIds, named]) {
    expect(await nameOf(id)).not.toBe('No');
    expect(await updatesOf(id)).toHaveLength(1);
  }
});

it('notices a change of the database also for a row that is created', async () => {
  const { scope, owner, databaseId } = await setUp(0);
  const late = await adaptLateAttributes(
    null,
    { type: 'record', name: '', parentId: databaseId, databaseId, fields: {} },
    await fetchNodeTree(databaseId)
  );
  const isCurrent = () => database.transaction().execute(late.isCurrent);
  expect(await isCurrent()).toBe(true);
  await updateNode({
    ...scope,
    userId: owner.id,
    nodeId: databaseId,
    updater: (attributes) =>
      ({ ...attributes, name: 'Sales' }) as NodeAttributes,
  });
  expect(await isCurrent()).toBe(false);
});

it('reads again what the same request has changed', async () => {
  const { databaseId, rowIds, rename, send } = await setUp(2);
  const mutations = [
    await rename(rowIds[0]!, 'First'),
    await rename(rowIds[0]!, 'Second'),
    await rename(databaseId, 'Sales'),
    await rename(rowIds[1]!, 'Below'),
  ];
  const found = afterReading();
  expect(await send(mutations)).toEqual(mutations.map(() => MutationStatus.OK));
  expect(found).toEqual([true, false, true, false]);
  expect(await updatesOf(rowIds[0]!)).toHaveLength(3);
  await nameOf(rowIds[0]!);
  expect(await nameOf(databaseId)).toBe('Sales');
  expect(await nameOf(rowIds[1]!)).toBe('Below');
});

it('does not read rows within a conversation ahead while chat is off', async () => {
  const { rowIds, rename, send } = await setUp(2, 'channel');
  const mutations = await Promise.all(rowIds.map((id) => rename(id, 'No')));
  config.chat.enabled = false;
  const found = afterReading();
  expect(await send(mutations)).toEqual([
    MutationStatus.FORBIDDEN,
    MutationStatus.FORBIDDEN,
  ]);
  expect(found).toEqual([false, false]);
  expect(await nameOf(rowIds[0]!)).toBe('Row 0');
});
