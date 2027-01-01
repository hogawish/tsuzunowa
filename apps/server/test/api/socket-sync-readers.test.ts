import { expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import * as groups from '@colanode/server/lib/groups';
import { createNode } from '@colanode/server/lib/nodes';
import { SocketSyncReaders } from '@colanode/server/services/socket-sync-readers';

import {
  createAccount,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

it('uses a fresh round for checks that arrive during a read', async () => {
  const people = Array.from({ length: 50 }, () => generateId(IdType.User));
  const joined = generateId(IdType.User);
  const workspaceId = generateId(IdType.Workspace);
  const rootId = generateId(IdType.Space);
  const reader = new SocketSyncReaders(() => [...people]);
  const firstAnswer = Promise.withResolvers<Map<string, true | string>>();
  const revoked = people[0]!;
  const check = (id: string) => reader.getAccess(workspaceId, id, rootId);
  const lookup = vi
    .spyOn(groups, 'findSyncReaders')
    .mockImplementationOnce(() => firstAnswer.promise)
    .mockImplementationOnce(
      async (_workspace, _root, _node, ids) =>
        new Map(ids.filter((id) => id !== revoked).map((id) => [id, rootId]))
    );
  try {
    const before = check(revoked);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      workspaceId,
      rootId,
      rootId,
      people
    );
    people.push(joined);
    const after = Promise.all(people.map(check));
    firstAnswer.resolve(new Map([[revoked, rootId]]));
    expect(await before).toBe(rootId);
    expect(await after).toEqual([false, ...people.slice(1).map(() => rootId)]);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls[1]?.[3]).toEqual(people);
  } finally {
    firstAnswer.resolve(new Map());
    lookup.mockRestore();
  }
});

it('agrees with ordinary root authorization across recipient batches and membership changes', async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const owner = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const other = await createUser({
    workspaceId: workspace.id,
    account: await createAccount(),
    role: 'collaborator',
  });
  const rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: owner.id,
  });
  const people = [
    other.id,
    ...Array.from({ length: 128 }, () => generateId(IdType.User)),
    owner.id,
  ];
  const reader = new SocketSyncReaders(() => people);
  const rootAccess = (id: string) => reader.getAccess(workspace.id, id, rootId);
  const baseline = (id: string) =>
    groups.getRootSyncAccess(workspace.id, id, rootId);
  expect(await rootAccess(owner.id)).toBe(await baseline(owner.id));
  expect(await rootAccess(other.id)).toBe(await baseline(other.id));
  expect(await rootAccess(owner.id)).toBe(rootId);
  expect(await rootAccess(other.id)).toBe(false);
  expect(await reader.getAccess(workspace.id, other.id, null)).toBe(true);

  const groupId = generateId(IdType.Node);
  await database
    .insertInto('workspace_groups')
    .values({
      id: groupId,
      workspace_id: workspace.id,
      name: 'Readers',
      description: '',
      created_by: owner.id,
      updated_by: owner.id,
    })
    .execute();
  await database
    .insertInto('workspace_group_members')
    .values({
      workspace_id: workspace.id,
      group_id: groupId,
      user_id: other.id,
      created_by: owner.id,
    })
    .execute();
  await database
    .insertInto('workspace_group_grants')
    .values({
      workspace_id: workspace.id,
      group_id: groupId,
      target_id: rootId,
      role: 'viewer',
      created_by: owner.id,
    })
    .execute();
  expect(await rootAccess(other.id)).toBe(await baseline(other.id));
  expect(await rootAccess(other.id)).toBe(rootId);

  await database
    .updateTable('users')
    .set({ role: 'none' })
    .where('id', '=', other.id)
    .execute();
  expect(await reader.getAccess(workspace.id, other.id, null)).toBe(false);
  await database
    .updateTable('users')
    .set({ status: UserStatus.Removed })
    .where('id', '=', owner.id)
    .execute();
  expect(await rootAccess(owner.id)).toBe(await baseline(owner.id));
  expect(await rootAccess(owner.id)).toBe(false);
  await database
    .updateTable('users')
    .set({ status: UserStatus.Active })
    .where('id', '=', owner.id)
    .execute();
  // A workspace that is being moved here still sends its changes.
  await database
    .updateTable('workspaces')
    .set({ status: WorkspaceStatus.Moving })
    .where('id', '=', workspace.id)
    .execute();
  expect(await reader.getAccess(workspace.id, owner.id, null)).toBe(true);
  expect(await rootAccess(owner.id)).toBe(rootId);
  expect(await rootAccess(owner.id)).toBe(await baseline(owner.id));
  await database
    .updateTable('workspaces')
    .set({ status: WorkspaceStatus.Inactive })
    .where('id', '=', workspace.id)
    .execute();
  expect(await rootAccess(owner.id)).toBe(await baseline(owner.id));
  expect(await rootAccess(owner.id)).toBe(false);
});

it('keeps the same chat policy as the ordinary root check', async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const owner = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const other = await createUser({
    workspaceId: workspace.id,
    account: await createAccount(),
    role: 'collaborator',
  });
  const chat = generateId(IdType.Chat);
  const original = config.chat.enabled;
  const reader = new SocketSyncReaders(() => [owner.id, other.id]);
  try {
    config.chat.enabled = true;
    expect(
      await createNode({
        workspaceId: workspace.id,
        userId: owner.id,
        nodeId: chat,
        rootId: chat,
        attributes: {
          type: 'chat',
          collaborators: { [owner.id]: 'viewer', [other.id]: 'viewer' },
        },
      })
    ).toBe(true);
    expect(await reader.getAccess(workspace.id, other.id, chat)).toBe(true);
    expect(await reader.getAccess(workspace.id, other.id, chat)).toBe(
      await groups.getRootSyncAccess(workspace.id, other.id, chat)
    );
    config.chat.enabled = false;
    expect(await reader.getAccess(workspace.id, other.id, chat)).toBe(false);
    expect(await reader.getAccess(workspace.id, other.id, chat)).toBe(
      await groups.getRootSyncAccess(workspace.id, other.id, chat)
    );
  } finally {
    config.chat.enabled = original;
  }
});

it('retries a failed batch only when the next check arrives', async () => {
  const userId = generateId(IdType.User);
  const workspace = generateId(IdType.Workspace);
  const root = generateId(IdType.Space);
  const reader = new SocketSyncReaders(() => [userId]);
  const lookup = vi
    .spyOn(groups, 'findSyncReaders')
    .mockRejectedValueOnce(new Error('Read interrupted'))
    .mockResolvedValueOnce(new Map([[userId, root]]));
  try {
    await expect(reader.getAccess(workspace, userId, root)).rejects.toThrow(
      'Read interrupted'
    );
    expect(await reader.getAccess(workspace, userId, root)).toBe(root);
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally {
    lookup.mockRestore();
  }
});
