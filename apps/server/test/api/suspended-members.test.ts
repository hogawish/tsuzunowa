import { randomUUID } from 'node:crypto';

import { afterAll, beforeEach, expect, it, vi } from 'vitest';

import {
  AccountStatus,
  UserStatus,
  type SpaceAttributes,
  type WorkspaceRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type {
  SelectAccount,
  SelectUser,
  SelectWorkspace,
} from '@colanode/server/data/schema';
import {
  resumeAccount,
  suspendAccount,
} from '@colanode/server/lib/account-suspension';
import { config } from '@colanode/server/lib/config';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const oldOperators = config.administration.operatorAccountIds;
afterAll(async () => {
  config.administration.operatorAccountIds = oldOperators;
  await app.close();
});

type Headers = Record<string, string>;
let owner: SelectAccount;
let operator: SelectAccount;
let ownerUser: SelectUser;
let workspace: SelectWorkspace;
let space: string;
// The owner in the app, a key for members and invitations, and a key for
// everything in the workspace.
let session: Headers;
let membership: Headers;
let access: Headers;

const call = (
  headers: Headers,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object
) => app.inject({ headers, method, url, payload, remoteAddress: '127.0.0.11' });
const manage = (
  headers: Headers,
  method: Parameters<typeof call>[1],
  path: string,
  payload?: object
) =>
  call(
    headers,
    method,
    `/agent/v1/administration/workspaces/${workspace.id}${path}`,
    payload
  );
const invite = (email: string) =>
  manage(membership, 'POST', '/invitations', { email, role: 'collaborator' });
const setRole = (
  way: 'app' | 'membership' | 'access',
  user: SelectUser,
  role: WorkspaceRole
) =>
  way === 'app'
    ? call(
        session,
        'PATCH',
        `/client/v1/workspaces/${workspace.id}/users/${user.id}/role`,
        { role }
      )
    : manage(
        way === 'access' ? access : membership,
        'PATCH',
        `/users/${user.id}/role`,
        { role }
      );

const suspend = async (account: SelectAccount) =>
  expect(
    await suspendAccount({ accountId: account.id, actorId: null })
  ).toMatchObject({ type: 'success' });
const resume = async (account: SelectAccount) =>
  expect(
    await resumeAccount({ accountId: account.id, actorId: operator.id })
  ).toMatchObject({ type: 'success' });
const isSuspended = async (account: SelectAccount) =>
  (
    await database
      .selectFrom('accounts')
      .select('status')
      .where('id', '=', account.id)
      .executeTakeFirstOrThrow()
  ).status === AccountStatus.Suspended;
const join = (
  account: SelectAccount,
  role: WorkspaceRole,
  status = UserStatus.Active
) => createUser({ workspaceId: workspace.id, account, role, status });
const memberOf = (account: SelectAccount) =>
  database
    .selectFrom('users')
    .select(['role', 'status'])
    .where('workspace_id', '=', workspace.id)
    .where('account_id', '=', account.id)
    .executeTakeFirst();
const removed = { role: 'none', status: UserStatus.Removed };

/** The answer is a refusal that does not say why. */
const refused = (response: { statusCode: number; body: string }) => {
  expect(response.statusCode).toBe(403);
  expect(response.body).not.toMatch(/suspen/i);
};

beforeEach(async () => {
  [owner, operator] = await Promise.all([createAccount(), createAccount()]);
  config.administration.operatorAccountIds = [operator.id];
  workspace = await createWorkspace({ createdBy: owner.id });
  await database
    .updateTable('workspaces')
    .set({ agent_access_enabled: true })
    .where('id', '=', workspace.id)
    .execute();
  ownerUser = await join(owner, 'owner');
  space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: ownerUser.id,
  });

  const device = await createDevice({ accountId: owner.id });
  session = buildAuthHeader(device.token);
  const issue = async (name: string) => {
    const issued = await call(
      session,
      'POST',
      '/client/v1/accounts/agent-management-keys',
      {
        workspaceId: workspace.id,
        name,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }
    );
    expect(issued.statusCode).toBe(201);
    return buildAuthHeader(issued.json().token);
  };
  access = await issue('access');
  membership = await issue('membership');
  const key = await database
    .selectFrom('agent_management_keys')
    .select(['id', 'membership_version'])
    .where('account_id', '=', owner.id)
    .where('name', '=', 'membership')
    .executeTakeFirstOrThrow();
  const grantId = randomUUID();
  await database
    .insertInto('agent_membership_delegations')
    .values({
      account_id: owner.id,
      workspace_id: workspace.id,
      enabled: true,
      grant_id: grantId,
      membership_version: key.membership_version,
      managed_space_ids: [space],
      changed_by: owner.id,
      changed_at: new Date(),
    })
    .execute();
  await database
    .updateTable('agent_management_keys')
    .set({ purpose: 'membership', membership_grant_id: grantId })
    .where('id', '=', key.id)
    .execute();
  vi.restoreAllMocks();
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
});

it('invites a new person only while their account is not suspended', async () => {
  const person = await createAccount();
  await suspend(person);
  refused(await invite(person.email));
  expect(await memberOf(person)).toBeUndefined();
  expect(jobService.addJob).not.toHaveBeenCalled();
  expect(await isSuspended(person)).toBe(true);

  await resume(person);
  expect((await invite(person.email)).statusCode).toBe(201);
  expect(await memberOf(person)).toMatchObject({ role: 'collaborator' });
  expect(jobService.addJob).toHaveBeenCalledOnce();
});

it('invites a removed person back only while they are not suspended', async () => {
  const person = await createAccount();
  await join(person, 'none', UserStatus.Removed);
  await suspend(person);
  refused(await invite(person.email));
  expect(await memberOf(person)).toEqual(removed);
  expect(jobService.addJob).not.toHaveBeenCalled();
  expect(await isSuspended(person)).toBe(true);

  await resume(person);
  expect((await invite(person.email)).statusCode).toBe(200);
  expect(await memberOf(person)).toMatchObject({ role: 'collaborator' });
});

it('changes nothing when a suspended member is invited', async () => {
  const person = await createAccount();
  await join(person, 'guest');
  await suspend(person);
  const again = await invite(person.email);
  expect(again.statusCode).toBe(200);
  expect(again.json()).toMatchObject({ role: 'guest' });
  expect(jobService.addJob).not.toHaveBeenCalled();
});

it('sends an invitation again only while the person is not suspended', async () => {
  const person = await createAccount({ status: AccountStatus.Pending });
  const user = await join(person, 'collaborator');
  const resend = () =>
    manage(membership, 'POST', `/invitations/${user.id}/resend`);
  await suspend(person);
  refused(await resend());
  expect(jobService.addJob).not.toHaveBeenCalled();

  await resume(person);
  expect((await resend()).statusCode).toBe(204);
  expect(jobService.addJob).toHaveBeenCalledOnce();
});

const ways = ['app', 'membership', 'access'] as const;

it.each(ways)(
  'returns no suspended person to the workspace (%s)',
  async (way) => {
    const person = await createAccount();
    const user = await join(person, 'none', UserStatus.Removed);
    await suspend(person);
    refused(await setRole(way, user, 'guest'));
    expect(await memberOf(person)).toEqual(removed);
    expect(await isSuspended(person)).toBe(true);

    await resume(person);
    expect((await setRole(way, user, 'guest')).statusCode).toBe(200);
    expect(await memberOf(person)).toMatchObject({ role: 'guest' });
  }
);

it.each(ways)('raises no role of a suspended member (%s)', async (way) => {
  const person = await createAccount();
  const user = await join(person, 'guest');
  await suspend(person);
  refused(await setRole(way, user, 'collaborator'));
  refused(await setRole(way, user, 'admin'));
  expect(await memberOf(person)).toMatchObject({ role: 'guest' });

  await resume(person);
  expect((await setRole(way, user, 'collaborator')).statusCode).toBe(200);
});

it.each(ways)(
  'still lowers the role of a suspended member and removes them (%s)',
  async (way) => {
    const person = await createAccount();
    const user = await join(person, 'collaborator');
    await suspend(person);
    for (const role of ['collaborator', 'guest', 'none'] as const) {
      expect((await setRole(way, user, role)).statusCode).toBe(200);
      expect(await memberOf(person)).toMatchObject({ role });
    }
    expect(await isSuspended(person)).toBe(true);
  }
);

it('cancels only an invitation that was open before the suspension', async () => {
  const [member, invited] = await Promise.all([
    createAccount(),
    createAccount({ status: AccountStatus.Pending }),
  ]);
  const memberUser = await join(member, 'collaborator');
  const invitedUser = await join(invited, 'collaborator');
  const cancel = (user: SelectUser) =>
    manage(membership, 'DELETE', `/invitations/${user.id}`);
  // A member is not an invitation, suspended or not.
  refused(await cancel(memberUser));
  await suspend(member);
  await suspend(invited);
  refused(await cancel(memberUser));
  expect(await memberOf(member)).toMatchObject({ role: 'collaborator' });

  expect((await cancel(invitedUser)).statusCode).toBe(204);
  expect(await memberOf(invited)).toEqual(removed);
  expect(await isSuspended(invited)).toBe(true);
});

it('lists people the same before and during a suspension', async () => {
  const [member, invited] = await Promise.all([
    createAccount(),
    createAccount({ status: AccountStatus.Pending }),
  ]);
  await join(member, 'collaborator');
  await join(invited, 'collaborator');
  const list = async () => {
    const listed = await manage(membership, 'GET', '/invitations');
    expect(listed.statusCode).toBe(200);
    return listed.json();
  };
  const before = await list();
  expect(before).toHaveLength(3);
  // A suspension that ended earlier must not list anyone twice.
  await suspend(member);
  await resume(member);
  await suspend(member);
  await suspend(invited);
  expect(await list()).toEqual(before);
});

it('gives a suspended person no Space and no Agent key', async () => {
  const person = await createAccount();
  const user = await join(person, 'collaborator');
  const addToSpace = (headers: Headers) =>
    manage(headers, 'PATCH', `/spaces/${space}/members/${user.id}`, {
      role: 'viewer',
    });
  const keyInput = () => ({
    name: 'helper',
    scopes: { [space]: 'read' },
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const createKey = () =>
    manage(access, 'POST', '/keys', { ...keyInput(), accountId: person.id });
  const collaborators = async () => {
    const node = await database
      .selectFrom('nodes')
      .select('attributes')
      .where('id', '=', space)
      .executeTakeFirstOrThrow();
    return (node.attributes as SpaceAttributes).collaborators;
  };
  await suspend(person);
  refused(await addToSpace(membership));
  refused(await addToSpace(access));
  refused(await createKey());
  expect(await collaborators()).toEqual({ [ownerUser.id]: 'admin' });

  await resume(person);
  expect((await addToSpace(membership)).statusCode).toBe(204);
  expect(await collaborators()).toMatchObject({ [user.id]: 'viewer' });
  const created = await createKey();
  expect(created.statusCode).toBe(201);

  // The suspension revokes the key. Changing it does not bring it back.
  await suspend(person);
  const change = () =>
    manage(access, 'PATCH', `/keys/${created.json().id}`, keyInput());
  refused(await change());
  await resume(person);
  refused(await change());
});
