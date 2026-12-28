import { afterAll, beforeEach, expect, it, vi } from 'vitest';

import {
  AccountStatus,
  generateId,
  IdType,
  MutationStatus,
  spaceAttributesSchema,
  UserStatus,
  type NodeRole,
  type SpaceAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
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
import { sendWorkspaceInvitationEmail } from '@colanode/server/lib/accounts';
import { config } from '@colanode/server/lib/config';
import { fetchNodeUpdates } from '@colanode/server/lib/nodes';
import { emailService } from '@colanode/server/services/email-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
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

let operator: SelectAccount;
let person: SelectAccount;
let ownerUser: SelectUser;
let user: SelectUser;
let workspace: SelectWorkspace;
let space: string;
let page: string;
let headers: Record<string, string>;

const call = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  payload?: object
) =>
  app.inject({
    headers,
    method,
    url: `/client/v1/workspaces/${workspace.id}${path}`,
    payload,
    remoteAddress: '127.0.0.12',
  });
const suspend = async () =>
  expect(
    await suspendAccount({ accountId: person.id, actorId: null })
  ).toMatchObject({ type: 'success' });
const resume = async () =>
  expect(
    await resumeAccount({ accountId: person.id, actorId: operator.id })
  ).toMatchObject({ type: 'success' });
const setRole = (role: string) =>
  call('PATCH', `/users/${user.id}/role`, { role });
const roleOf = async () =>
  (
    await database
      .selectFrom('users')
      .select('role')
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow()
  ).role;

const mutate = async (mutation: object): Promise<number> => {
  const response = await call('POST', '/mutations', { mutations: [mutation] });
  expect(response.statusCode).toBe(200);
  return response.json().results[0].status;
};
/** Changes the people of the Space the way the app does. */
const setCollaborator = async (role: NodeRole | null) => {
  const updates = await fetchNodeUpdates(space);
  const ydoc = new YDoc(updates.map(({ data }) => data));
  const attributes = ydoc.getObject<SpaceAttributes>();
  const collaborators = { ...attributes.collaborators };
  if (role) collaborators[user.id] = role;
  else delete collaborators[user.id];
  const update = ydoc.update(spaceAttributesSchema, {
    ...attributes,
    collaborators,
  });
  const createdAt = new Date().toISOString();
  return mutate({
    id: generateId(IdType.Mutation),
    createdAt,
    type: 'node.update',
    data: {
      nodeId: space,
      updateId: generateId(IdType.Update),
      createdAt,
      data: encodeState(update!),
    },
  });
};
const spaceRole = async () => {
  const stored = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', space)
    .executeTakeFirstOrThrow();
  const synced = await database
    .selectFrom('collaborations')
    .select('role')
    .where('node_id', '=', space)
    .where('collaborator_id', '=', user.id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  const role = (stored.attributes as SpaceAttributes).collaborators[user.id];
  expect(synced?.role).toBe(role);
  return role;
};

beforeEach(async () => {
  let owner: SelectAccount;
  [owner, operator, person] = await Promise.all([
    createAccount(),
    createAccount(),
    createAccount(),
  ]);
  config.administration.operatorAccountIds = [operator.id];
  workspace = await createWorkspace({ createdBy: owner.id });
  ownerUser = await createUser({
    workspaceId: workspace.id,
    account: owner,
    role: 'owner',
  });
  user = await createUser({
    workspaceId: workspace.id,
    account: person,
    role: 'collaborator',
  });
  const place = { workspaceId: workspace.id, userId: ownerUser.id };
  space = await createSpaceNode(place);
  page = await createPageNode({ ...place, parentId: space, rootId: space });
  headers = buildAuthHeader(
    (await createDevice({ accountId: owner.id })).token
  );
  vi.restoreAllMocks();
});

it('adds a member to a group only while they are not suspended', async () => {
  const created = await call('POST', '/groups/manage', {
    action: 'create',
    name: 'Team',
    description: '',
  });
  const { groupId } = created.json();
  await call('POST', '/groups/manage', {
    action: 'grant.set',
    groupId,
    targetId: space,
    role: 'editor',
  });
  const member = (action: 'member.add' | 'member.remove') =>
    call('POST', '/groups/manage', { action, groupId, targetUserId: user.id });
  const isMember = async () =>
    !!(await database
      .selectFrom('workspace_group_members')
      .select('user_id')
      .where('group_id', '=', groupId)
      .where('user_id', '=', user.id)
      .executeTakeFirst());

  await suspend();
  const refused = await member('member.add');
  expect(refused.statusCode).toBe(404);
  // The app shows a message only when it comes with a code.
  expect(refused.json()).toEqual({
    code: 'not_found',
    message: 'Group or member is unavailable.',
  });
  expect(refused.body).not.toMatch(/suspen/i);
  expect(await isMember()).toBe(false);

  await resume();
  expect((await member('member.add')).statusCode).toBe(200);
  expect(await isMember()).toBe(true);
  // Taking access away still works during a suspension.
  await suspend();
  expect((await member('member.remove')).statusCode).toBe(200);
  expect(await isMember()).toBe(false);
});

it('shares a page with a member only while they are not suspended', async () => {
  const share = (input: object) =>
    call('PUT', `/page-shares/${page}/viewers`, {
      viewerId: user.id,
      enabled: true,
      ...input,
    });
  const shared = async () =>
    (
      await database
        .selectFrom('page_shares')
        .select('role')
        .where('page_id', '=', page)
        .where('viewer_id', '=', user.id)
        .executeTakeFirst()
    )?.role;

  await suspend();
  const refused = await share({});
  expect(refused.statusCode).toBe(404);
  expect(refused.body).not.toMatch(/suspen/i);
  expect(await shared()).toBeUndefined();

  await resume();
  expect((await share({})).statusCode).toBe(200);
  expect(await shared()).toBe('viewer');
  await suspend();
  expect((await share({ role: 'editor' })).statusCode).toBe(404);
  expect(await shared()).toBe('viewer');

  await resume();
  expect((await share({ role: 'editor' })).statusCode).toBe(200);
  await suspend();
  expect((await share({ role: 'viewer' })).statusCode).toBe(200);
  expect(await shared()).toBe('viewer');
  expect((await share({ enabled: false })).statusCode).toBe(200);
  expect(await shared()).toBeUndefined();
});

it.each(['page', 'space'] as const)(
  'invites a member to a %s by email only while they are not suspended',
  async (kind) => {
    const invite = () =>
      call(
        'POST',
        kind === 'page'
          ? `/page-shares/${page}/invitations`
          : `/space-invitations/${space}`,
        { email: person.email, role: 'viewer' }
      );
    await suspend();
    const refused = await invite();
    expect(refused.statusCode).toBe(kind === 'page' ? 403 : 404);
    expect(refused.body).not.toMatch(/suspen|token/i);
    await resume();
    expect((await invite()).json()).toEqual({ type: 'shared' });
  }
);

it('gives a member more of a Space only while they are not suspended', async () => {
  await suspend();
  expect(await setCollaborator('viewer')).toBe(MutationStatus.FORBIDDEN);
  expect(await spaceRole()).toBeUndefined();

  await resume();
  expect(await setCollaborator('editor')).toBe(MutationStatus.OK);
  await suspend();
  expect(await setCollaborator('admin')).toBe(MutationStatus.FORBIDDEN);
  expect(await spaceRole()).toBe('editor');
  expect(await setCollaborator('viewer')).toBe(MutationStatus.OK);
  expect(await spaceRole()).toBe('viewer');
  expect(await setCollaborator(null)).toBe(MutationStatus.OK);
  expect(await spaceRole()).toBeUndefined();
});

it('creates no Space that already includes a suspended member', async () => {
  const create = () =>
    mutate(
      buildCreateNodeMutation({
        nodeId: generateId(IdType.Space),
        attributes: {
          type: 'space',
          name: 'New',
          visibility: 'private',
          collaborators: { [ownerUser.id]: 'admin', [user.id]: 'viewer' },
        },
      })
    );
  await suspend();
  expect(await create()).toBe(MutationStatus.FORBIDDEN);
  await resume();
  expect(await create()).toBe(MutationStatus.CREATED);
});

it('sends no invitation email that was queued before a suspension', async () => {
  const sent = vi.spyOn(emailService, 'sendEmail').mockResolvedValue(undefined);
  const { email, web } = config;
  config.email = { enabled: true } as typeof email;
  config.web = { protocol: 'https', domain: 'app.example.com' } as typeof web;
  try {
    await suspend();
    await sendWorkspaceInvitationEmail(user.id);
    expect(sent).not.toHaveBeenCalled();
    await resume();
    await sendWorkspaceInvitationEmail(user.id);
    expect(sent).toHaveBeenCalledOnce();
  } finally {
    config.email = email;
    config.web = web;
  }
});

const settles = async (work: PromiseLike<unknown>) => {
  let settled = false;
  void work.then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  return settled;
};

it('refuses a role change that waited for a suspension', async () => {
  await setRole('guest');
  let change!: ReturnType<typeof setRole>;
  await database.transaction().execute(async (tx) => {
    await tx
      .selectFrom('accounts')
      .select('id')
      .where('id', '=', person.id)
      .forUpdate()
      .execute();
    await tx
      .insertInto('account_suspensions')
      .values({
        account_id: person.id,
        previous_status: AccountStatus.Active,
        suspended_by: null,
        suspended_at: new Date(),
      })
      .execute();
    await tx
      .updateTable('accounts')
      .set({ status: AccountStatus.Suspended })
      .where('id', '=', person.id)
      .execute();
    change = setRole('admin');
    // The change cannot finish while the suspension is being stored.
    expect(await settles(change)).toBe(false);
    expect(await roleOf()).toBe('guest');
  });
  expect((await change).statusCode).toBe(403);
  expect(await roleOf()).toBe('guest');
});

it('never raises a role after the suspension when both happen at once', async () => {
  for (let round = 0; round < 8; round++) {
    await setRole('guest');
    const [suspended, changed] = await Promise.all([
      suspendAccount({ accountId: person.id, actorId: null }),
      setRole('collaborator'),
    ]);
    expect(suspended).toMatchObject({ type: 'success' });
    // Either the change came first and counts, or it was refused.
    expect([200, 403]).toContain(changed.statusCode);
    expect(await roleOf()).toBe(
      changed.statusCode === 200 ? 'collaborator' : 'guest'
    );
    expect((await setRole('admin')).statusCode).toBe(403);
    await resume();
  }
  expect(
    await database
      .selectFrom('users')
      .select('status')
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow()
  ).toEqual({ status: UserStatus.Active });
});
