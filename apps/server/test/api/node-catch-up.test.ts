import { afterAll, expect, it } from 'vitest';

import {
  generateId,
  IdType,
  nodeCatchUpByteLimit,
  UserStatus,
  type GroupAction,
  type NodeAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import {
  createNode,
  readNodeCatchUp,
  updateNode,
  type NodeCatchUpLimits,
} from '@colanode/server/lib/nodes';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';
import type { WorkspaceContext } from '@colanode/server/types/api';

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

const fixture = async () => {
  const ownerAccount = await createAccount();
  const memberAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: ownerAccount.id });
  const owner = await createUser({
    workspaceId: workspace.id,
    account: ownerAccount,
    role: 'owner',
  });
  const member = await createUser({
    workspaceId: workspace.id,
    account: memberAccount,
    role: 'collaborator',
  });
  const ownerDevice = await createDevice({ accountId: ownerAccount.id });
  const memberDevice = await createDevice({ accountId: memberAccount.id });
  const ownerHeaders = buildAuthHeader(ownerDevice.token);
  const memberHeaders = buildAuthHeader(memberDevice.token);
  const base = `/client/v1/workspaces/${workspace.id}`;

  const space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: owner.id,
  });
  const page = await createPageNode({
    workspaceId: workspace.id,
    userId: owner.id,
    parentId: space,
    rootId: space,
  });

  const manage = (action: GroupAction) =>
    app.inject({
      method: 'POST',
      url: `${base}/groups/manage`,
      headers: ownerHeaders,
      payload: action,
    });

  const catchUpResponse = async (
    nodes: { id: string; after: string }[],
    headers = memberHeaders
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/node-catch-up`,
      headers,
      payload: { nodes },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response;
  };
  const catchUp = async (
    nodes: { id: string; after: string }[],
    headers = memberHeaders
  ) =>
    (await catchUpResponse(nodes, headers)).json<{
      updates: { id: string; nodeId: string; revision: string }[];
    }>().updates;

  // The read itself, for the cases that need to hold it to an allowance the
  // route does not offer. It reads as the owner, who is in the space.
  const read = (
    nodes: { id: string; after: string }[],
    limits?: NodeCatchUpLimits
  ) =>
    readNodeCatchUp(
      {
        id: workspace.id,
        user: { id: owner.id },
      } as WorkspaceContext,
      nodes,
      limits
    );

  return {
    workspace,
    owner,
    ownerDevice,
    member,
    ownerHeaders,
    memberHeaders,
    space,
    page,
    manage,
    catchUp,
    catchUpResponse,
    read,
  };
};

const rename = async (
  workspaceId: string,
  userId: string,
  nodeId: string,
  name: string
) => {
  const updated = await updateNode({
    nodeId,
    userId,
    workspaceId,
    updater: (attributes) => ({ ...attributes, name }) as NodeAttributes,
  });
  expect(updated).toBe(true);
};

it('hands over what the caller is missing, and nothing it already holds', async () => {
  const f = await fixture();
  await rename(f.workspace.id, f.owner.id, f.page, 'Second');
  await rename(f.workspace.id, f.owner.id, f.page, 'Third');

  const all = await f.catchUp([{ id: f.page, after: '0' }], f.ownerHeaders);
  expect(all).toHaveLength(3);
  expect(all.map((update) => update.nodeId)).toEqual([f.page, f.page, f.page]);

  // Asked from where the caller stands, only the rest comes back.
  const rest = await f.catchUp(
    [{ id: f.page, after: all[0]!.revision }],
    f.ownerHeaders
  );
  expect(rest.map((update) => update.id)).toEqual([all[1]!.id, all[2]!.id]);

  // And nothing at all once it is current.
  expect(
    await f.catchUp([{ id: f.page, after: all[2]!.revision }], f.ownerHeaders)
  ).toEqual([]);
});

it('hands nothing to a user of the workspace who is not in the space', async () => {
  const f = await fixture();
  expect(await f.catchUp([{ id: f.page, after: '0' }])).toEqual([]);
});

it('hands updates to a user who reaches the space only through a group', async () => {
  const f = await fixture();
  const created = await f.manage({
    action: 'create',
    name: 'Animation',
    description: '',
  });
  expect(created.statusCode, created.body).toBe(200);
  const groupId = created.json<{ groupId: string }>().groupId;

  await f.manage({ action: 'member.add', groupId, targetUserId: f.member.id });
  expect(await f.catchUp([{ id: f.page, after: '0' }])).toEqual([]);

  await f.manage({
    action: 'grant.set',
    groupId,
    targetId: f.space,
    role: 'viewer',
  });
  expect(
    (await f.catchUp([{ id: f.page, after: '0' }])).map(
      (update) => update.nodeId
    )
  ).toEqual([f.page]);

  // And stops the moment the grant is taken away.
  await f.manage({ action: 'grant.remove', groupId, targetId: f.space });
  expect(await f.catchUp([{ id: f.page, after: '0' }])).toEqual([]);
});

it('refuses a user whose place in the workspace has been taken away', async () => {
  const f = await fixture();
  const created = await f.manage({
    action: 'create',
    name: 'Everyone',
    description: '',
  });
  const groupId = created.json<{ groupId: string }>().groupId;
  await f.manage({ action: 'member.add', groupId, targetUserId: f.member.id });
  await f.manage({
    action: 'grant.set',
    groupId,
    targetId: f.space,
    role: 'viewer',
  });
  expect(await f.catchUp([{ id: f.page, after: '0' }])).toHaveLength(1);

  await database
    .updateTable('users')
    .set({ status: UserStatus.Removed })
    .where('id', '=', f.member.id)
    .execute();

  // The route is behind the same workspace check as the rest of the client
  // API, so a user who is no longer one never reaches the read at all.
  const response = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${f.workspace.id}/node-catch-up`,
    headers: f.memberHeaders,
    payload: { nodes: [{ id: f.page, after: '0' }] },
  });
  expect(response.statusCode).toBe(403);
});

it('leaves out what the chat policy hides, while the rest of the space comes through', async () => {
  const f = await fixture();
  const channel = generateId(IdType.Channel);
  expect(
    await createNode({
      nodeId: channel,
      rootId: f.space,
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      attributes: { type: 'channel', name: 'Hidden', parentId: f.space },
    })
  ).toBe(true);

  const asked = [
    { id: f.page, after: '0' },
    { id: channel, after: '0' },
  ];

  const original = config.chat.enabled;
  try {
    config.chat.enabled = true;
    expect(
      new Set(
        (await f.catchUp(asked, f.ownerHeaders)).map((update) => update.nodeId)
      )
    ).toEqual(new Set([f.page, channel]));

    config.chat.enabled = false;
    expect(
      (await f.catchUp(asked, f.ownerHeaders)).map((update) => update.nodeId)
    ).toEqual([f.page]);
  } finally {
    config.chat.enabled = original;
  }
});

it('stops at the allowance it is given, and the rest follows without a gap', async () => {
  const f = await fixture();
  const second = await createPageNode({
    workspaceId: f.workspace.id,
    userId: f.owner.id,
    parentId: f.space,
    rootId: f.space,
  });
  for (const name of ['Second', 'Third', 'Fourth']) {
    await rename(f.workspace.id, f.owner.id, f.page, name);
    await rename(f.workspace.id, f.owner.id, second, name);
  }

  const asked = [
    { id: f.page, after: '0' },
    { id: second, after: '0' },
  ];
  const everything = await f.read(asked);
  expect(everything).toHaveLength(8);

  const held = (limits: NodeCatchUpLimits) => f.read(asked, limits);

  // Cut by count, and by size: either way the answer is the front of the
  // same revision-ordered list, so no node in it has a hole.
  const byCount = await held({ updates: 3, bytes: 1024 * 1024 });
  expect(byCount.map((update) => update.id)).toEqual(
    everything.slice(0, 3).map((update) => update.id)
  );

  const bySize = await held({
    updates: 200,
    bytes: Buffer.byteLength(
      JSON.stringify({ updates: everything.slice(0, 1) })
    ),
  });
  expect(bySize.map((update) => update.id)).toEqual([everything[0]!.id]);

  expect(await held({ updates: 200, bytes: 1 })).toEqual([]);

  // Picking up from where a cut answer stopped, per node, yields exactly the
  // remainder: nothing is skipped and nothing is handed over twice.
  const applied = new Map<string, string>();
  for (const update of byCount) {
    applied.set(update.nodeId, update.revision);
  }
  const remainder = await f.read(
    asked.map((node) => ({
      id: node.id,
      after: applied.get(node.id) ?? '0',
    }))
  );
  expect(remainder.map((update) => update.id)).toEqual(
    everything.slice(3).map((update) => update.id)
  );
});

it('leaves an oversized update and all later updates to the regular stream', async () => {
  const f = await fixture();
  const [initial] = await f.catchUp(
    [{ id: f.page, after: '0' }],
    f.ownerHeaders
  );
  expect(initial).toBeDefined();
  await rename(
    f.workspace.id,
    f.owner.id,
    f.page,
    'a'.repeat(Math.ceil((nodeCatchUpByteLimit * 3) / 4))
  );
  await rename(f.workspace.id, f.owner.id, f.page, 'After the large update');

  const withPrefix = await f.catchUpResponse(
    [{ id: f.page, after: '0' }],
    f.ownerHeaders
  );
  expect(Buffer.byteLength(withPrefix.body)).toBeLessThanOrEqual(
    nodeCatchUpByteLimit
  );
  expect(withPrefix.json().updates).toEqual([
    expect.objectContaining({ id: initial!.id }),
  ]);
  const fromOversized = await f.catchUpResponse(
    [{ id: f.page, after: initial!.revision }],
    f.ownerHeaders
  );
  expect(fromOversized.json()).toEqual({ updates: [] });

  const stream = new NodeUpdatesSynchronizer(
    'ordinary',
    {
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      accountId: f.ownerDevice.device.account_id,
      deviceId: f.ownerDevice.device.id,
    },
    { type: 'node.updates', rootId: f.space },
    initial!.revision
  );
  const remaining = (await stream.fetchData())?.items ?? [];
  expect(remaining).toHaveLength(2);
  expect(remaining.map(({ data }) => data.nodeId)).toEqual([f.page, f.page]);
  expect(BigInt(remaining[0]!.cursor)).toBeGreaterThan(
    BigInt(initial!.revision)
  );
  expect(BigInt(remaining[1]!.cursor)).toBeGreaterThan(
    BigInt(remaining[0]!.cursor)
  );
  expect(Buffer.byteLength(JSON.stringify(remaining[0]!.data))).toBeGreaterThan(
    nodeCatchUpByteLimit
  );
  expect(Buffer.byteLength(JSON.stringify(remaining[1]!.data))).toBeLessThan(
    nodeCatchUpByteLimit
  );
});

it('hands a space itself only to those in it, and from the moment they are', async () => {
  const f = await fixture();
  const asked = [{ id: f.space, after: '0' }];
  const setRole = (role: 'viewer' | null) =>
    updateNode({
      nodeId: f.space,
      userId: f.owner.id,
      workspaceId: f.workspace.id,
      updater: (attributes) => {
        if (attributes.type !== 'space') return null;
        const collaborators = { ...attributes.collaborators };
        if (role) collaborators[f.member.id] = role;
        else delete collaborators[f.member.id];
        return { ...attributes, collaborators };
      },
    });

  // Neither its name nor that there is one.
  const refused = await f.catchUpResponse(asked);
  expect(refused.json()).toEqual({ updates: [] });

  expect(await setRole('viewer')).toBe(true);
  const { revision } = await database
    .selectFrom('nodes')
    .select('revision')
    .where('id', '=', f.space)
    .executeTakeFirstOrThrow();
  const given = await f.catchUp(asked);
  expect(given.map((update) => update.nodeId)).toEqual([f.space, f.space]);
  expect(given.at(-1)!.revision).toBe(revision.toString());

  expect(await setRole(null)).toBe(true);
  expect(await f.catchUp(asked)).toEqual([]);
});
