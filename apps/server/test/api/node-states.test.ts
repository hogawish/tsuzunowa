import { afterAll, expect, it } from 'vitest';

import { UserStatus, type GroupAction } from '@colanode/core';
import { database } from '@colanode/server/data/database';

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

  const states = async (ids: string[], headers = memberHeaders) => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/node-states`,
      headers,
      payload: { ids },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{
      states: { id: string; revision: string; state: string }[];
    }>().states;
  };

  return {
    workspace,
    owner,
    member,
    ownerHeaders,
    memberHeaders,
    space,
    page,
    manage,
    states,
  };
};

it('hands a state to the collaborator of the space it sits in', async () => {
  const f = await fixture();

  const states = await f.states([f.page], f.ownerHeaders);
  expect(states).toHaveLength(1);
  expect(states[0]!.id).toBe(f.page);
  expect(states[0]!.state.length).toBeGreaterThan(0);

  // The revision it is handed out with is the one the node carries, so the
  // caller can tell what it has been told about.
  const node = await database
    .selectFrom('nodes')
    .select('revision')
    .where('id', '=', f.page)
    .executeTakeFirstOrThrow();
  expect(states[0]!.revision).toBe(node.revision.toString());
});

it('hands nothing to a user of the workspace who is not in the space', async () => {
  const f = await fixture();
  expect(await f.states([f.page])).toEqual([]);
});

it('answers each of those who ask for the same at once by what they may see', async () => {
  const f = await fixture();
  const asked = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      index % 3 === 0
        ? f.states([f.page, f.space])
        : f.states([f.space, f.page], f.ownerHeaders)
    )
  );
  const alone = await f.states([f.page, f.space], f.ownerHeaders);
  expect(alone.map(({ id }) => id).sort()).toEqual([f.page, f.space].sort());
  asked.forEach((states, index) =>
    expect(states).toEqual(index % 3 === 0 ? [] : alone)
  );
});

it('hands a state to a user who reaches the space only through a group', async () => {
  const f = await fixture();
  const created = await f.manage({
    action: 'create',
    name: 'Animation',
    description: '',
  });
  expect(created.statusCode, created.body).toBe(200);
  const groupId = created.json<{ groupId: string }>().groupId;

  await f.manage({ action: 'member.add', groupId, targetUserId: f.member.id });
  expect(await f.states([f.page])).toEqual([]);

  await f.manage({
    action: 'grant.set',
    groupId,
    targetId: f.space,
    role: 'viewer',
  });
  expect((await f.states([f.page])).map((state) => state.id)).toEqual([f.page]);

  // And stops the moment the grant is taken away.
  await f.manage({ action: 'grant.remove', groupId, targetId: f.space });
  expect(await f.states([f.page])).toEqual([]);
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
  expect(await f.states([f.page])).toHaveLength(1);

  await database
    .updateTable('users')
    .set({ status: UserStatus.Removed })
    .where('id', '=', f.member.id)
    .execute();

  // The route is behind the same workspace check as the rest of the client
  // API, so a user who is no longer one never reaches the read at all.
  const response = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${f.workspace.id}/node-states`,
    headers: f.memberHeaders,
    payload: { ids: [f.page] },
  });
  expect(response.statusCode).toBe(403);
});
