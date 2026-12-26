import { afterAll, beforeEach, expect, it } from 'vitest';

import {
  type AccessAttention,
  AccountStatus,
  type NodeRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { updateNode } from '@colanode/server/lib/nodes';

import { createRequest, createTeam, signIn } from '../helpers/access';
import { buildTestApp } from '../helpers/app';
import {
  createAccount,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const request = createRequest(app, '10.63');
const operators = config.administration.operatorAccountIds;
afterAll(async () => {
  config.administration.operatorAccountIds = operators;
  await app.close();
});

const accounts = '/client/v1/accounts/server-administration/accounts';
let operator: Record<string, string>;
let team: Awaited<
  ReturnType<typeof createTeam<'owner' | 'admin' | 'collaborator'>>
>;
let base: string;

beforeEach(async () => {
  const account = await createAccount({ name: 'Operator' });
  config.administration.operatorAccountIds = [account.id];
  operator = await signIn(account.id);
  team = await createTeam(['owner', 'admin', 'collaborator']);
  base = `/client/v1/workspaces/${team.workspaceId}`;
});

const setAccess = async (
  spaceId: string,
  userId: string,
  role: NodeRole
): Promise<void> => {
  const changed = await updateNode({
    nodeId: spaceId,
    userId: team.people.owner.userId,
    workspaceId: team.workspaceId,
    updater: (current) =>
      current.type === 'space'
        ? {
            ...current,
            collaborators: { ...current.collaborators, [userId]: role },
          }
        : null,
  });
  expect(changed).toBe(true);
};
const createSpace = async (name: string, ...others: string[]) => {
  const id = await createSpaceNode({
    workspaceId: team.workspaceId,
    userId: team.people.collaborator.userId,
    name,
  });
  for (const userId of others) await setAccess(id, userId, 'admin');
  return id;
};
const suspend = (accountId: string) =>
  request(operator, 'POST', `${accounts}/${accountId}/suspend`, {});
const resume = (accountId: string) =>
  request(operator, 'POST', `${accounts}/${accountId}/resume`, {});

/** What is shown before suspending, and before removing from the workspace. */
const counts = async (person = team.people.collaborator) => {
  const found = await request(operator, 'POST', `${accounts}/search`, {
    search: person.account.email,
  });
  const access = await request(
    team.people.owner.headers,
    'GET',
    `${base}/users/${person.userId}/previous-access`
  );
  return [
    found.json().items[0].onlyAdminOfSpaces,
    access.json().spacesWithoutOtherAdmin,
  ];
};
const review = async (
  headers = team.people.owner.headers
): Promise<AccessAttention['spacesWithFewAdmins']> =>
  (await request(headers, 'GET', `${base}/access/attention`)).json()
    .spacesWithFewAdmins;

it('counts the spaces that lose their only active admin', async () => {
  const { owner, admin, collaborator } = team.people;
  expect(await counts()).toEqual([0, 0]);
  const space = await createSpace('Plans');
  expect(await counts()).toEqual([1, 1]);

  // Editing is not enough to manage a space.
  await setAccess(space, admin.userId, 'editor');
  expect(await counts()).toEqual([1, 1]);
  await setAccess(space, admin.userId, 'admin');
  expect(await counts()).toEqual([0, 0]);
  expect(await counts(admin)).toEqual([0, 0]);

  // A suspended admin does not count until the account is resumed.
  await suspend(admin.account.id);
  expect(await counts()).toEqual([1, 1]);
  await resume(admin.account.id);
  expect(await counts()).toEqual([0, 0]);

  // Nor does someone who was removed from the workspace.
  await request(owner.headers, 'PATCH', `${base}/users/${admin.userId}/role`, {
    role: 'none',
  });
  expect(await counts()).toEqual([1, 1]);

  // The number is a warning. It stops neither change.
  await request(
    owner.headers,
    'PATCH',
    `${base}/users/${collaborator.userId}/role`,
    { role: 'none' }
  );
  await suspend(collaborator.account.id);
});

it('does not count an admin who has not signed up yet', async () => {
  const invited = await createAccount({ name: 'Invited' });
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Pending })
    .where('id', '=', invited.id)
    .execute();
  const user = await createUser({
    workspaceId: team.workspaceId,
    account: invited,
    role: 'collaborator',
  });
  const space = await createSpace('Plans', user.id);
  expect(await counts()).toEqual([1, 1]);
  // Suspending the invited person changes nothing about who can manage it.
  const found = await request(operator, 'POST', `${accounts}/search`, {
    search: invited.email,
  });
  expect(found.json().items[0].onlyAdminOfSpaces).toBe(0);
  expect((await review()).map((entry) => entry.space.id)).toEqual([space]);
});

it('does not count a group, which can never manage a space', async () => {
  const { owner, admin, collaborator } = team.people;
  const space = await createSpace('Plans');
  const manage = (
    headers: Record<string, string>,
    payload: object,
    expected?: number
  ) => request(headers, 'POST', `${base}/groups/manage`, payload, expected);
  const { groupId } = (
    await manage(owner.headers, {
      action: 'create',
      name: 'Team',
      description: '',
    })
  ).json();
  await manage(owner.headers, {
    action: 'member.add',
    groupId,
    targetUserId: admin.userId,
  });
  const grant = { action: 'grant.set', groupId, targetId: space };
  await manage(collaborator.headers, { ...grant, role: 'admin' }, 400);
  await manage(collaborator.headers, { ...grant, role: 'editor' });
  expect(await counts()).toEqual([1, 1]);
  expect(await review()).toMatchObject([
    { space: { id: space }, admin: { userId: collaborator.userId } },
  ]);
});

it('counts shared workspaces only before a suspension', async () => {
  const { collaborator } = team.people;
  await createSpace('Plans');
  for (const kind of ['personal', 'team'] as const) {
    const workspace = await createWorkspace({
      createdBy: collaborator.account.id,
    });
    await database
      .updateTable('workspaces')
      .set({ kind })
      .where('id', '=', workspace.id)
      .execute();
    const user = await createUser({
      workspaceId: workspace.id,
      account: collaborator.account,
      role: 'owner',
    });
    await createSpaceNode({ workspaceId: workspace.id, userId: user.id });
    const report = await request(
      collaborator.headers,
      'GET',
      `/client/v1/workspaces/${workspace.id}/access/attention`
    );
    expect(report.json().spacesWithFewAdmins).toHaveLength(
      kind === 'team' ? 1 : 0
    );
  }
  // One here and one in the other team, not the personal one.
  expect(await counts()).toEqual([2, 1]);
});

it('lists the spaces with one active admin or none, without hidden names', async () => {
  const { owner, admin, collaborator } = team.people;
  const own = await createSpaceNode({
    workspaceId: team.workspaceId,
    userId: owner.userId,
    name: 'Open space',
  });
  const secret = await createSpace('Secret space');
  await createSpace('Two admins', owner.userId);
  const person = ({ account, userId }: typeof owner) => ({
    userId,
    name: account.name,
    email: account.email,
  });
  expect(await review()).toEqual([
    {
      space: { id: own, type: 'space', name: 'Open space' },
      admin: person(owner),
    },
    {
      space: { id: secret, type: 'space', name: null, hidden: true },
      admin: person(collaborator),
    },
  ]);

  await suspend(collaborator.account.id);
  const report = await review();
  // Spaces that nobody can manage come first.
  expect(report[0]).toEqual({
    space: { id: secret, type: 'space', name: null, hidden: true },
    admin: null,
  });
  expect(report.map(({ admin: only }) => only?.userId)).toEqual([
    undefined,
    owner.userId,
    owner.userId,
  ]);

  const csv = (
    await request(admin.headers, 'GET', `${base}/access/export/attention`)
  ).body;
  expect(csv).toContain(
    `Space without an active admin,,,space,${secret},(name hidden),,`
  );
  expect(csv).toContain(
    `Space with one active admin,The owner,${owner.account.email},space,${own},(name hidden),admin,`
  );
  expect(csv).not.toContain('Secret space');
  await request(
    collaborator.headers,
    'GET',
    `${base}/access/attention`,
    undefined,
    401
  );
});
