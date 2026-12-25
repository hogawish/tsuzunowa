import { afterAll, beforeEach, expect, it } from 'vitest';

import {
  AccountStatus,
  generateId,
  IdType,
  type InviteeSearchResult,
  type InviteeSearchTarget,
  UserStatus,
  type WorkspaceKind,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import type { SelectAccount } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';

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
const creation = config.workspace.creation;
afterAll(() => {
  config.workspace.creation = creation;
  return app.close();
});
beforeEach(() => {
  config.workspace.creation = 'managed';
});

// Letters only, so that a tag never matches an email made from an id.
const newTag = () =>
  'q' +
  Array.from({ length: 10 }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26))
  ).join('');

const headersFor = async (account: SelectAccount) =>
  buildAuthHeader((await createDevice({ accountId: account.id })).token);

const setup = async (kind: WorkspaceKind | null = 'team') => {
  const tag = newTag();
  const person = (name: string, status?: AccountStatus) =>
    createAccount({
      name: `${name} ${tag}`,
      email: `${name.toLowerCase()}.${tag}@example.com`,
      status,
    });
  const [owner, admin, member, guest, stranger] = await Promise.all([
    person('Owner'),
    person('Admin'),
    person('Member'),
    person('Guest'),
    person('Stranger'),
  ]);
  const workspace = await createWorkspace({ createdBy: owner.id });
  await database
    .updateTable('workspaces')
    .set({ kind })
    .where('id', '=', workspace.id)
    .execute();
  const join = (
    account: SelectAccount,
    role: 'owner' | 'admin' | 'collaborator' | 'guest' | 'none',
    status?: UserStatus
  ) => createUser({ account, workspaceId: workspace.id, role, status });
  const users = {
    owner: await join(owner, 'owner'),
    admin: await join(admin, 'admin'),
    member: await join(member, 'collaborator'),
    guest: await join(guest, 'guest'),
  };
  return {
    tag,
    person,
    join,
    workspace,
    users,
    accounts: { owner, admin, member, guest, stranger },
  };
};

type Fixture = Awaited<ReturnType<typeof setup>>;

/** A Space and page that this member administers. */
const ownPage = async ({ workspace }: Fixture, userId: string) => {
  const fixture = { workspaceId: workspace.id, userId };
  const spaceId = await createSpaceNode(fixture);
  const pageId = await createPageNode({
    ...fixture,
    rootId: spaceId,
    parentId: spaceId,
  });
  return { spaceId, pageId };
};

const search = async (
  workspaceId: string,
  headers: Record<string, string>,
  query: string,
  target: InviteeSearchTarget
) => {
  const response = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${workspaceId}/invitee-search`,
    headers,
    payload: { query, target },
  });
  return {
    status: response.statusCode,
    people: response.json<Partial<InviteeSearchResult>>().people,
    names: response
      .json<Partial<InviteeSearchResult>>()
      .people?.map(({ name }) => name.split(' ')[0])
      .sort(),
  };
};

it.each(['owner', 'admin'] as const)(
  'lets a Workspace %s find everyone registered on the server',
  async (role) => {
    const fixture = await setup();
    const { tag, workspace, users, accounts } = fixture;
    const { spaceId, pageId } = await ownPage(fixture, users[role].id);
    const headers = await headersFor(accounts[role]);
    const others = ['Admin', 'Guest', 'Member', 'Owner', 'Stranger'].filter(
      (name) => name.toLowerCase() !== role
    );
    for (const target of [
      { type: 'page', id: pageId },
      { type: 'space', id: spaceId },
      { type: 'workspace' },
    ] as const) {
      const result = await search(workspace.id, headers, tag, target);
      expect(result.status).toBe(200);
      expect(result.names).toEqual(others);
      expect(result.people!.filter(({ inWorkspace }) => !inWorkspace)).toEqual([
        {
          name: accounts.stranger.name,
          email: accounts.stranger.email,
          avatar: null,
          inWorkspace: false,
          currentRole: null,
        },
      ]);
    }
  }
);

it('limits a member who can share to the people of that Workspace', async () => {
  const fixture = await setup();
  const { tag, workspace, users, accounts } = fixture;
  const { spaceId, pageId } = await ownPage(fixture, users.member.id);
  const headers = await headersFor(accounts.member);
  for (const target of [
    { type: 'page', id: pageId },
    { type: 'space', id: spaceId },
  ] as const) {
    const result = await search(workspace.id, headers, tag, target);
    expect(result.names).toEqual(['Admin', 'Guest', 'Owner']);
  }
  expect(
    (await search(workspace.id, headers, tag, { type: 'workspace' })).status
  ).toBe(404);
});

it('refuses people who cannot share the target', async () => {
  const fixture = await setup();
  const { tag, workspace, users, accounts } = fixture;
  const owned = await ownPage(fixture, users.owner.id);
  const guestOwned = await ownPage(fixture, users.guest.id);
  const other = await setup();
  const otherOwned = await ownPage(other, other.users.owner.id);
  const [member, guest, owner, stranger] = await Promise.all([
    headersFor(accounts.member),
    headersFor(accounts.guest),
    headersFor(accounts.owner),
    headersFor(accounts.stranger),
  ]);
  const page = (id: string) => ({ type: 'page', id }) as const;

  expect(
    (await search(workspace.id, member, tag, page(owned.pageId))).status
  ).toBe(404);
  // A guest may administer a Space, and still gets no directory.
  for (const target of [
    page(guestOwned.pageId),
    { type: 'space', id: guestOwned.spaceId },
    { type: 'workspace' },
  ] as const)
    expect((await search(workspace.id, guest, tag, target)).status).toBe(404);
  // Neither another Workspace's page nor a Space id sent as a page id.
  for (const id of [otherOwned.pageId, owned.spaceId])
    expect((await search(workspace.id, owner, tag, page(id))).status).toBe(404);
  expect(
    (await search(workspace.id, stranger, tag, { type: 'workspace' })).status
  ).toBe(403);
});

it.each([
  ['a personal Workspace', 'personal', 'managed'],
  ['a Workspace without a recorded kind', null, 'managed'],
  ['a server where anyone can create a team Workspace', 'team', 'all'],
] as const)(
  'does not open the server directory from %s',
  async (_, kind, policy) => {
    config.workspace.creation = policy;
    const fixture = await setup(kind);
    const { tag, workspace, users, accounts } = fixture;
    const { pageId } = await ownPage(fixture, users.owner.id);
    const headers = await headersFor(accounts.owner);
    for (const target of [
      { type: 'page', id: pageId },
      { type: 'workspace' },
    ] as const)
      expect((await search(workspace.id, headers, tag, target)).names).toEqual([
        'Admin',
        'Guest',
        'Member',
      ]);
  }
);

it('leaves out inactive accounts, removed people and the searcher', async () => {
  const fixture = await setup();
  const { tag, person, join, workspace, accounts } = fixture;
  await person('Pending', AccountStatus.Pending);
  await person('Unverified', AccountStatus.Unverified);
  // Any status added later, such as a suspension, must stay hidden as well.
  await person('Suspended', 3 as AccountStatus);
  await join(await person('Invited', AccountStatus.Pending), 'collaborator');
  await join(await person('Norole'), 'none');
  await join(await person('Removed'), 'collaborator', UserStatus.Removed);
  const result = await search(
    workspace.id,
    await headersFor(accounts.owner),
    tag,
    { type: 'workspace' }
  );
  expect(result.names).toEqual(['Admin', 'Guest', 'Member', 'Stranger']);
});

it('reports the current access, including access from a parent and a share', async () => {
  const fixture = await setup();
  const { tag, workspace, users, accounts } = fixture;
  const { spaceId, pageId } = await ownPage(fixture, users.owner.id);
  const child = await createPageNode({
    workspaceId: workspace.id,
    userId: users.owner.id,
    rootId: spaceId,
    parentId: pageId,
  });
  await database
    .insertInto('page_shares')
    .values({ page_id: pageId, viewer_id: users.guest.id, role: 'editor' })
    .execute();
  const headers = await headersFor(accounts.owner);
  const roles = async (target: InviteeSearchTarget) =>
    Object.fromEntries(
      (await search(workspace.id, headers, tag, target)).people!.map(
        ({ name, currentRole }) => [name.split(' ')[0], currentRole]
      )
    );
  expect(await roles({ type: 'page', id: child })).toEqual({
    Admin: null,
    Guest: 'editor',
    Member: null,
    Stranger: null,
  });
  expect(await roles({ type: 'space', id: spaceId })).toMatchObject({
    Guest: null,
  });
  expect(await roles({ type: 'workspace' })).toEqual({
    Admin: 'admin',
    Guest: 'guest',
    Member: 'collaborator',
    Stranger: null,
  });
});

it('matches names and the start of addresses, never a shared domain', async () => {
  const { tag, workspace, accounts } = await setup();
  const domain = `${tag}.example.com`;
  await createAccount({ name: `山田 ${tag}太郎`, email: `ytaro@${domain}` });
  const headers = await headersFor(accounts.owner);
  const count = async (query: string) =>
    (await search(workspace.id, headers, query, { type: 'workspace' })).people!
      .length;

  expect(await count(`山田${tag}太`)).toBe(1);
  expect(await count(`  STRANGER\u3000${tag.toUpperCase()} `)).toBe(1);
  expect(await count(`stranger.${tag}@exam`)).toBe(1);
  expect(await count(`ytaro@${tag}`)).toBe(1);
  expect(await count(`@${tag}`)).toBe(0);
  expect(await count(`${tag}.example`)).toBe(0);
  // Wildcards are ordinary characters.
  expect(await count(`stranger%${tag}`)).toBe(0);
  expect(await count(`stranger_${tag}`)).toBe(0);
});

it('needs two characters to find someone outside the Workspace', async () => {
  const { workspace, accounts, join } = await setup();
  const [inside, outside] = await Promise.all(
    ['inside', 'outside'].map((name) =>
      createAccount({
        name: '龘',
        email: `${name}-${generateId(IdType.Account)}@example.com`,
      })
    )
  );
  await join(inside!, 'collaborator');
  const headers = await headersFor(accounts.owner);
  const target = { type: 'workspace' } as const;
  const one = await search(workspace.id, headers, '龘', target);
  expect(one.people!.map(({ email }) => email)).toEqual([inside!.email]);
  expect(one.people!.map(({ email }) => email)).not.toContain(outside!.email);
  expect((await search(workspace.id, headers, '  ', target)).status).toBe(400);
});

it('returns at most ten people and no way to read on', async () => {
  const { tag, workspace, accounts } = await setup();
  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      createAccount({ name: `Many ${tag} ${index}` })
    )
  );
  const headers = await headersFor(accounts.owner);
  const response = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${workspace.id}/invitee-search`,
    headers,
    payload: { query: `many${tag}`, target: { type: 'workspace' } },
  });
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(Object.keys(response.json())).toEqual(['people']);
  expect(response.json<InviteeSearchResult>().people).toHaveLength(10);
  const paged = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${workspace.id}/invitee-search`,
    headers,
    payload: { query: tag, target: { type: 'workspace' }, offset: 10 },
  });
  expect(paged.statusCode).toBe(400);
});

it('limits how often one account may search, across its devices', async () => {
  const { tag, workspace, accounts } = await setup();
  const target = { type: 'workspace' } as const;
  const { inviteeSearch, inviteeSearchDaily } = config.rateLimits;
  const devices = [
    await headersFor(accounts.owner),
    await headersFor(accounts.owner),
  ];
  for (let index = 0; index < inviteeSearch.limit; index++) {
    const device = devices[index % devices.length]!;
    expect((await search(workspace.id, device, tag, target)).status).toBe(200);
  }
  const headers = await headersFor(accounts.owner);
  expect((await search(workspace.id, headers, tag, target)).status).toBe(429);
  // Another person is not affected.
  expect(
    (await search(workspace.id, await headersFor(accounts.admin), tag, target))
      .status
  ).toBe(200);

  await redis.del(`rt:is:${accounts.owner.id}`);
  expect((await search(workspace.id, headers, tag, target)).status).toBe(200);
  await redis.del(`rt:is:${accounts.owner.id}`);
  await redis.set(
    `rt:isd:${accounts.owner.id}`,
    String(inviteeSearchDaily.limit)
  );
  expect((await search(workspace.id, headers, tag, target)).status).toBe(429);
});

it('does not accept an Agent key of the Workspace owner', async () => {
  const { tag, workspace, accounts } = await setup();
  const headers = await headersFor(accounts.owner);
  const spaceId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: (
      await database
        .selectFrom('users')
        .select('id')
        .where('workspace_id', '=', workspace.id)
        .where('account_id', '=', accounts.owner.id)
        .executeTakeFirstOrThrow()
    ).id,
  });
  const issued = await app.inject({
    method: 'POST',
    url: '/client/v1/accounts/agent-keys',
    headers,
    payload: {
      workspaceId: workspace.id,
      name: 'test',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      scopes: { [spaceId]: 'write' },
      allowWorkspaceCreation: false,
      allowSpaceCreation: false,
    },
  });
  expect(issued.statusCode).toBe(201);
  const key = buildAuthHeader(issued.json<{ token: string }>().token);
  const target = { type: 'workspace' } as const;
  expect((await search(workspace.id, key, tag, target)).status).toBe(401);
  // The Agent API has no such search either.
  const response = await app.inject({
    method: 'POST',
    url: `/agent/v1/workspaces/${workspace.id}/invitee-search`,
    headers: key,
    payload: { query: tag, target },
  });
  expect(response.statusCode).toBe(404);
});
