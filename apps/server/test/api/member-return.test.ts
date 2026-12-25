import { randomUUID } from 'node:crypto';

import { afterAll, beforeEach, expect, it, vi } from 'vitest';

import { spaceAttributesSchema, type SpaceAttributes } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type {
  SelectAccount,
  SelectUser,
  SelectWorkspace,
} from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { fetchNodeUpdates, updateNode } from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';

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
const oldOperators = config.administration.operatorAccountIds;
afterAll(async () => {
  config.administration.operatorAccountIds = oldOperators;
  await app.close();
});

let owner: SelectAccount;
let member: SelectAccount;
let workspace: SelectWorkspace;
let ownerUser: SelectUser;
let memberUser: SelectUser;
let ownerHeaders: Record<string, string>;
let memberHeaders: Record<string, string>;
let sharedSpace: string;
let groupSpace: string;
let ownSpace: string;
let sharedPage: string;

const call = (
  headers: Record<string, string>,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: object
) => app.inject({ headers, method, url, payload, remoteAddress: '127.0.0.10' });
const auth = async (accountId: string) =>
  buildAuthHeader((await createDevice({ accountId })).token);
const base = () => `/client/v1/workspaces/${workspace.id}`;
const setRole = (role: string, extra: object = {}) =>
  call(ownerHeaders, 'PATCH', `${base()}/users/${memberUser.id}/role`, {
    role,
    ...extra,
  });
const collaborators = async (spaceId: string) => {
  const stored = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', spaceId)
    .executeTakeFirstOrThrow();
  const updates = await fetchNodeUpdates(spaceId);
  const synced = new YDoc(updates.map(({ data }) => data));
  // What clients receive always says the same as what the server checks.
  expect(synced.getObject<SpaceAttributes>().collaborators).toEqual(
    (stored.attributes as SpaceAttributes).collaborators
  );
  return (stored.attributes as SpaceAttributes).collaborators;
};
const canOpen = async (spaceId: string) =>
  (await call(memberHeaders, 'GET', `${base()}/browse/${spaceId}`))
    .statusCode === 200;
const canOpenPage = async () =>
  (await call(memberHeaders, 'GET', `${base()}/page-shares/${sharedPage}`))
    .statusCode === 200;
const access = async () => ({
  shared: await canOpen(sharedSpace),
  group: await canOpen(groupSpace),
  own: await canOpen(ownSpace),
  page: await canOpenPage(),
});
const everything = { shared: true, group: true, own: true, page: true };
const nothing = { shared: false, group: false, own: false, page: false };

beforeEach(async () => {
  [owner, member] = await Promise.all([createAccount(), createAccount()]);
  workspace = await createWorkspace({ createdBy: owner.id });
  ownerUser = await createUser({
    workspaceId: workspace.id,
    account: owner,
    role: 'owner',
  });
  memberUser = await createUser({
    workspaceId: workspace.id,
    account: member,
    role: 'collaborator',
  });
  ownerHeaders = await auth(owner.id);
  memberHeaders = await auth(member.id);
  const place = { workspaceId: workspace.id, userId: ownerUser.id };
  sharedSpace = await createSpaceNode(place);
  groupSpace = await createSpaceNode(place);
  const pageSpace = await createSpaceNode(place);
  ownSpace = await createSpaceNode({ ...place, userId: memberUser.id });
  sharedPage = await createPageNode({
    ...place,
    parentId: pageSpace,
    rootId: pageSpace,
  });

  const updates = await fetchNodeUpdates(sharedSpace);
  const ydoc = new YDoc(updates.map(({ data }) => data));
  const attributes = ydoc.getObject<SpaceAttributes>();
  const changed = await updateNode({
    nodeId: sharedSpace,
    userId: ownerUser.id,
    workspaceId: workspace.id,
    updater: (current) => ({
      ...current,
      collaborators: {
        ...attributes.collaborators,
        [memberUser.id]: 'editor',
      },
    }),
  } as Parameters<typeof updateNode>[0]);
  expect(changed).toBeTruthy();
  spaceAttributesSchema.parse(
    (
      await database
        .selectFrom('nodes')
        .select('attributes')
        .where('id', '=', sharedSpace)
        .executeTakeFirstOrThrow()
    ).attributes
  );

  await database
    .insertInto('page_shares')
    .values({ page_id: sharedPage, viewer_id: memberUser.id, role: 'viewer' })
    .execute();
  const groupId = randomUUID().replaceAll('-', '').slice(0, 30);
  await database
    .insertInto('workspace_groups')
    .values({
      id: groupId,
      workspace_id: workspace.id,
      name: 'Team',
      description: '',
      created_by: ownerUser.id,
      updated_by: ownerUser.id,
    })
    .execute();
  await database
    .insertInto('workspace_group_members')
    .values({
      workspace_id: workspace.id,
      group_id: groupId,
      user_id: memberUser.id,
      created_by: ownerUser.id,
    })
    .execute();
  await database
    .insertInto('workspace_group_grants')
    .values({
      workspace_id: workspace.id,
      group_id: groupId,
      target_id: groupSpace,
      role: 'viewer',
      created_by: ownerUser.id,
    })
    .execute();
  expect(await access()).toEqual(everything);
});

it('returns a removed member without their earlier access by default', async () => {
  expect((await setRole('none')).statusCode).toBe(200);
  expect(await access()).toEqual(nothing);

  const previous = `${base()}/users/${memberUser.id}/previous-access`;
  expect((await call(memberHeaders, 'GET', previous)).statusCode).toBe(403);
  expect((await call(ownerHeaders, 'GET', previous)).json()).toEqual({
    spaces: 2,
    spacesWithoutOtherAdmin: 1,
    pages: 1,
    groups: 1,
  });

  expect((await setRole('collaborator')).statusCode).toBe(200);
  expect(await access()).toEqual(nothing);
  expect(await collaborators(sharedSpace)).toEqual({ [ownerUser.id]: 'admin' });
  expect(await collaborators(ownSpace)).toEqual({});
  expect(
    await database
      .selectFrom('collaborations')
      .select('node_id')
      .where('collaborator_id', '=', memberUser.id)
      .where('deleted_at', 'is', null)
      .execute()
  ).toEqual([]);
  expect((await call(ownerHeaders, 'GET', previous)).json()).toEqual({
    spaces: 0,
    spacesWithoutOtherAdmin: 0,
    pages: 0,
    groups: 0,
  });
});

it('returns the earlier access only when that is chosen', async () => {
  expect((await setRole('none')).statusCode).toBe(200);
  expect(
    (await setRole('collaborator', { restoreAccess: true })).statusCode
  ).toBe(200);
  expect(await access()).toEqual(everything);
});

it('keeps the access of a member whose role changes', async () => {
  expect((await setRole('guest')).statusCode).toBe(200);
  expect((await setRole('collaborator')).statusCode).toBe(200);
  expect(await access()).toEqual(everything);
});

it('does not return a key made before the member was removed', async () => {
  const issued = await call(
    memberHeaders,
    'POST',
    '/client/v1/accounts/agent-keys',
    {
      workspaceId: workspace.id,
      name: 'key',
      scopes: { [ownSpace]: 'read' },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }
  );
  expect(issued.statusCode).toBe(201);
  const read = async () =>
    (
      await call(
        buildAuthHeader(issued.json().token),
        'GET',
        `/agent/v1/workspaces/${workspace.id}/nodes/${ownSpace}`
      )
    ).statusCode;
  expect(await read()).toBe(200);
  await setRole('none');
  await setRole('collaborator', { restoreAccess: true });
  expect(await read()).not.toBe(200);
});

it('forgets invitations that were waiting when the member returns', async () => {
  await setRole('none');
  const values = {
    email: member.email.toLowerCase(),
    role: 'viewer' as const,
    inviter_id: ownerUser.id,
    expires_at: new Date(Date.now() + 60_000),
  };
  await database
    .insertInto('page_invitations')
    .values({ ...values, page_id: sharedPage, token_hash: randomUUID() })
    .execute();
  await database
    .insertInto('space_invitations')
    .values({ ...values, space_id: sharedSpace, token_hash: randomUUID() })
    .execute();
  await setRole('collaborator');
  for (const table of ['page_invitations', 'space_invitations'] as const)
    expect(
      await database
        .selectFrom(table)
        .select('email')
        .where('email', '=', values.email)
        .execute()
    ).toEqual([]);
});

it('never returns earlier access through management keys or invitations', async () => {
  const operator = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  const operatorHeaders = await auth(operator.id);
  const issued = await call(
    operatorHeaders,
    'POST',
    '/client/v1/accounts/agent-management-keys',
    {
      workspaceId: null,
      name: 'manager',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }
  );
  expect(issued.statusCode).toBe(201);
  const manager = buildAuthHeader(issued.json().token);

  await setRole('none');
  // Inviting the same address again, one by one or from a list.
  await call(ownerHeaders, 'POST', `${base()}/users`, {
    users: [{ email: member.email, role: 'collaborator' }],
  });
  expect(await access()).toEqual(nothing);

  const returned = await call(
    manager,
    'PATCH',
    `/agent/v1/administration/workspaces/${workspace.id}/users/${memberUser.id}/role`,
    { role: 'collaborator' }
  );
  expect(returned.statusCode).toBe(200);
  expect(await access()).toEqual(nothing);
  expect(await collaborators(sharedSpace)).toEqual({ [ownerUser.id]: 'admin' });
});

it('invites a removed member back without their earlier access', async () => {
  const issued = await call(
    ownerHeaders,
    'POST',
    '/client/v1/accounts/agent-management-keys',
    {
      workspaceId: workspace.id,
      name: 'manager',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }
  );
  expect(issued.statusCode).toBe(201);
  const key = await database
    .selectFrom('agent_management_keys')
    .select(['id', 'membership_version'])
    .where('account_id', '=', owner.id)
    .executeTakeFirstOrThrow();
  const spaces = await database
    .selectFrom('nodes')
    .select('id')
    .where('workspace_id', '=', workspace.id)
    .where('type', '=', 'space')
    .execute();
  const grantId = randomUUID();
  await database
    .insertInto('agent_membership_delegations')
    .values({
      account_id: owner.id,
      workspace_id: workspace.id,
      enabled: true,
      grant_id: grantId,
      membership_version: key.membership_version,
      managed_space_ids: spaces.map((space) => space.id),
      changed_by: owner.id,
      changed_at: new Date(),
    })
    .execute();
  await database
    .updateTable('agent_management_keys')
    .set({ purpose: 'membership', membership_grant_id: grantId })
    .where('id', '=', key.id)
    .execute();

  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  await setRole('none');
  const invited = await call(
    buildAuthHeader(issued.json().token),
    'POST',
    `/agent/v1/administration/workspaces/${workspace.id}/invitations`,
    { email: member.email, role: 'collaborator' }
  );
  expect(invited.statusCode, invited.body).toBe(200);
  expect(invited.json().id).toBe(memberUser.id);
  expect(await access()).toEqual(nothing);
});
