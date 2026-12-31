import { expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  MutationStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { getRootSyncAccess } from '@colanode/server/lib/groups';
import {
  markNodeAsOpened,
  markNodeAsSeen,
} from '@colanode/server/lib/node-interactions';
import { NodeInteractionSynchronizer } from '@colanode/server/synchronizers/node-interactions';

import {
  createAccount,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

it('delivers each interaction only to its owner and advances past old cursors', async () => {
  const owner = await createAccount();
  const workspace = await createWorkspace({ createdBy: owner.id });
  const a = await createUser({
    workspaceId: workspace.id,
    account: owner,
    role: 'owner',
  });
  const b = await createUser({
    workspaceId: workspace.id,
    account: await createAccount(),
    role: 'collaborator',
  });
  const rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: a.id,
  });
  const nodeId = await createPageNode({
    workspaceId: workspace.id,
    userId: a.id,
    rootId,
    parentId: rootId,
  });
  const root = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', rootId)
    .executeTakeFirstOrThrow();
  const collaborators = (ids: string[]) =>
    database
      .updateTable('nodes')
      .set({
        attributes: JSON.stringify({
          ...root.attributes,
          collaborators: Object.fromEntries(ids.map((id) => [id, 'admin'])),
        }),
      })
      .where('id', '=', rootId)
      .execute();
  await collaborators([a.id, b.id]);
  const read = (user: typeof a, cursor = '0') =>
    new NodeInteractionSynchronizer(
      'personal',
      {
        userId: user.id,
        workspaceId: workspace.id,
        accountId: user.account_id,
        deviceId: generateId(IdType.Device),
      },
      { type: 'node.interactions', rootId },
      cursor
    );
  const write = (id: string) =>
    database
      .insertInto('node_interactions')
      .values({
        node_id: nodeId,
        collaborator_id: id,
        root_id: rootId,
        workspace_id: workspace.id,
        first_opened_at: new Date(),
      })
      .returning('revision')
      .executeTakeFirstOrThrow();

  expect(await getRootSyncAccess(workspace.id, b.id, rootId)).toBe(rootId);
  const first = await write(a.id);
  const event = {
    type: 'node.interaction.updated',
    nodeId,
    collaboratorId: a.id,
    rootId,
    workspaceId: workspace.id,
  } as const;
  const query = vi.spyOn(database, 'selectFrom');
  try {
    expect(await read(b).fetchDataFromEvent(event)).toBeNull();
    expect(query).not.toHaveBeenCalled();
  } finally {
    query.mockRestore();
  }
  expect(
    (await read(a).fetchDataFromEvent(event))?.items[0]?.data
  ).toMatchObject({ collaboratorId: a.id });
  expect(await read(b).fetchData()).toBeNull();
  await write(b.id);
  expect(
    (await read(b, first.revision).fetchData())?.items.map(({ data }) => data)
  ).toMatchObject([{ collaboratorId: b.id }]);
  await collaborators([a.id]);
  expect(await getRootSyncAccess(workspace.id, b.id, rootId)).toBe(false);
});

it('advances opening and seeing timestamps without applying older repeats', async () => {
  const account = await createAccount();
  const { id } = await createWorkspace({ createdBy: account.id });
  const owner = await createUser({ workspaceId: id, account, role: 'owner' });
  const nodeId = await createSpaceNode({ workspaceId: id, userId: owner.id });
  const workspace = {
    id,
    status: WorkspaceStatus.Active,
    user: { id: owner.id, role: 'owner' as const, accountId: account.id },
  };
  const old = '2025-01-01T00:00:00.000Z';
  const next = '2025-01-02T00:00:00.000Z';
  for (const at of [old, next, old, next]) {
    const meta = { id: generateId(IdType.Mutation), createdAt: at };
    const subject = { nodeId, collaboratorId: owner.id };
    expect(
      await markNodeAsOpened(workspace, {
        ...meta,
        type: 'node.interaction.opened',
        data: { ...subject, openedAt: at },
      })
    ).toBe(MutationStatus.OK);
    expect(
      await markNodeAsSeen(workspace, {
        ...meta,
        type: 'node.interaction.seen',
        data: { ...subject, seenAt: at },
      })
    ).toBe(MutationStatus.OK);
  }
  const row = await database
    .selectFrom('node_interactions')
    .selectAll()
    .where('node_id', '=', nodeId)
    .where('collaborator_id', '=', owner.id)
    .executeTakeFirstOrThrow();
  expect(row.first_opened_at?.toISOString()).toBe(old);
  expect(row.first_seen_at?.toISOString()).toBe(old);
  expect(row.last_opened_at?.toISOString()).toBe(next);
  expect(row.last_seen_at?.toISOString()).toBe(next);
});
