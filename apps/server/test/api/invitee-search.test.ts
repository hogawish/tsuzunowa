import { afterAll, beforeEach, expect, it, vi } from 'vitest';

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
import {
  resumeAccount,
  suspendAccount,
} from '@colanode/server/lib/account-suspension';
import { sendWorkspaceInvitationEmail } from '@colanode/server/lib/accounts';
import { config } from '@colanode/server/lib/config';
import { eventBus } from '@colanode/server/lib/event-bus';
import { emailService } from '@colanode/server/services/email-service';
import { jobService } from '@colanode/server/services/job-service';
import type { Event } from '@colanode/server/types/events';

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
  await person('Suspended', AccountStatus.Suspended);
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

type InviteBody = { email: string; role?: string; direct?: boolean };

const inviteTo = async (
  workspaceId: string,
  headers: Record<string, string>,
  place: 'page' | 'space',
  id: string,
  { email, role = 'viewer', direct = true }: InviteBody
) => {
  const response = await app.inject({
    method: 'POST',
    url:
      `/client/v1/workspaces/${workspaceId}/` +
      (place === 'page'
        ? `page-shares/${id}/invitations`
        : `space-invitations/${id}`),
    headers,
    payload: { email, role, direct },
  });
  return { status: response.statusCode, body: response.json() };
};

const membership = (workspaceId: string, account: SelectAccount) =>
  database
    .selectFrom('users')
    .select(['id', 'role', 'status', 'created_by'])
    .where('workspace_id', '=', workspaceId)
    .where('account_id', '=', account.id)
    .executeTakeFirst();

it.each([
  ['owner', 'page'],
  ['admin', 'page'],
  ['owner', 'space'],
  ['admin', 'space'],
] as const)(
  'lets a Workspace %s add a registered person to a %s without a link',
  async (role, place) => {
    const fixture = await setup();
    const { workspace, users, accounts } = fixture;
    const own = await ownPage(fixture, users[role].id);
    const id = place === 'page' ? own.pageId : own.spaceId;
    const headers = await headersFor(accounts[role]);
    const { stranger } = accounts;
    const jobs = vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
    const events: Event[] = [];
    const subscription = eventBus.subscribe((event) => events.push(event));

    // A link sent before stops working once the person is in.
    const link = await inviteTo(workspace.id, headers, place, id, {
      email: stranger.email,
      direct: false,
    });
    expect(link.body).toEqual({ type: 'invited', token: expect.any(String) });
    expect(await membership(workspace.id, stranger)).toBeUndefined();

    const result = await inviteTo(workspace.id, headers, place, id, {
      email: stranger.email.toUpperCase(),
      role: 'editor',
    });
    expect(result).toEqual({ status: 200, body: { type: 'shared' } });
    const member = await membership(workspace.id, stranger);
    expect(member).toMatchObject({
      role: 'guest',
      status: UserStatus.Active,
      created_by: accounts[role].id,
    });
    expect(events).toContainEqual({
      type: 'user.created',
      accountId: stranger.id,
      userId: member!.id,
      workspaceId: workspace.id,
    });
    eventBus.unsubscribe(subscription);
    expect(jobs.mock.calls).toEqual([
      [{ type: 'email.workspace.invitation.send', userId: member!.id }],
    ]);
    jobs.mockRestore();
    // The person's own devices learn who brought them in.
    const synced = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/sync',
      headers: await headersFor(stranger),
    });
    expect(synced.json().workspaces).toContainEqual(
      expect.objectContaining({
        id: workspace.id,
        name: workspace.name,
        user: {
          id: member!.id,
          accountId: stranger.id,
          role: 'guest',
          invitedBy: accounts[role].name,
        },
      })
    );
    const accepted = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${place}-invitations/accept`,
      headers: await headersFor(stranger),
      payload: { token: link.body.token },
    });
    expect(accepted.statusCode).toBe(404);
    const found = await search(workspace.id, headers, stranger.email, {
      type: place,
      id,
    });
    expect(found.people).toMatchObject([
      { inWorkspace: true, currentRole: 'editor' },
    ]);
  }
);

it('refuses to add someone directly for anyone who cannot search the server', async () => {
  const fixture = await setup();
  const { workspace, users, accounts } = fixture;
  const { stranger } = accounts;
  const [member, guest, owner] = await Promise.all([
    headersFor(accounts.member),
    headersFor(accounts.guest),
    headersFor(accounts.owner),
  ]);
  const memberOwned = await ownPage(fixture, users.member.id);
  const guestOwned = await ownPage(fixture, users.guest.id);
  const body = { email: stranger.email };
  for (const [headers, own] of [
    [member, memberOwned],
    [guest, guestOwned],
  ] as const) {
    expect(
      (await inviteTo(workspace.id, headers, 'page', own.pageId, body)).status
    ).toBe(403);
    expect(
      (await inviteTo(workspace.id, headers, 'space', own.spaceId, body)).status
    ).toBe(403);
  }
  // An owner who does not administer the page or Space.
  expect(
    (await inviteTo(workspace.id, owner, 'page', memberOwned.pageId, body))
      .status
  ).toBe(404);
  expect(
    (await inviteTo(workspace.id, owner, 'space', memberOwned.spaceId, body))
      .status
  ).toBe(403);
  expect(await membership(workspace.id, stranger)).toBeUndefined();
});

it.each([
  ['a personal Workspace', 'personal', 'managed'],
  ['a Workspace without a recorded kind', null, 'managed'],
  ['a server where anyone can create a team Workspace', 'team', 'all'],
] as const)('does not add anyone directly from %s', async (_, kind, policy) => {
  config.workspace.creation = policy;
  const fixture = await setup(kind);
  const { workspace, users, accounts } = fixture;
  const own = await ownPage(fixture, users.owner.id);
  const headers = await headersFor(accounts.owner);
  const { stranger, member } = accounts;
  for (const [place, id] of [
    ['page', own.pageId],
    ['space', own.spaceId],
  ] as const) {
    const direct = { email: stranger.email };
    expect(
      (await inviteTo(workspace.id, headers, place, id, direct)).status
    ).toBe(403);
    expect(await membership(workspace.id, stranger)).toBeUndefined();
    // Links and existing members work as before.
    expect(
      (
        await inviteTo(workspace.id, headers, place, id, {
          ...direct,
          direct: false,
        })
      ).body.type
    ).toBe('invited');
    expect(
      (
        await inviteTo(workspace.id, headers, place, id, {
          email: member.email,
        })
      ).body.type
    ).toBe('shared');
  }
});

it('does not add inactive, unknown or removed people directly', async () => {
  const fixture = await setup();
  const { tag, person, join, workspace, users, accounts } = fixture;
  const own = await ownPage(fixture, users.owner.id);
  const headers = await headersFor(accounts.owner);
  const removed = await person('Removed');
  await join(removed, 'none', UserStatus.Removed);
  const inactive = await Promise.all([
    person('Pending', AccountStatus.Pending),
    person('Unverified', AccountStatus.Unverified),
    person('Suspended', AccountStatus.Suspended),
  ]);
  for (const [place, id] of [
    ['page', own.pageId],
    ['space', own.spaceId],
  ] as const) {
    for (const email of [
      ...inactive.map((account) => account.email),
      removed.email,
      `nobody.${tag}@example.com`,
    ]) {
      const result = await inviteTo(workspace.id, headers, place, id, {
        email,
      });
      expect(result.status).toBe(403);
      expect(result.body).not.toHaveProperty('token');
    }
  }
  for (const account of inactive)
    expect(await membership(workspace.id, account)).toBeUndefined();
  expect(await membership(workspace.id, removed)).toMatchObject({
    role: 'none',
    status: UserStatus.Removed,
  });
});

it('does not find or add someone while their account is suspended', async () => {
  const fixture = await setup();
  const { workspace, users, accounts } = fixture;
  const own = await ownPage(fixture, users.owner.id);
  const headers = await headersFor(accounts.owner);
  const jobs = vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  const { stranger, member } = accounts;
  const strangerHeaders = await headersFor(stranger);
  const places = [
    ['page', own.pageId],
    ['space', own.spaceId],
  ] as const;
  const targets: InviteeSearchTarget[] = [
    ...places.map(([type, id]) => ({ type, id })),
    { type: 'workspace' },
  ];
  // Both are found first, as if picked just before the suspension.
  for (const target of targets)
    for (const { email } of [stranger, member])
      expect(
        (await search(workspace.id, headers, email, target)).people
      ).toHaveLength(1);
  for (const { id } of [stranger, member])
    expect(
      await suspendAccount({ accountId: id, actorId: null })
    ).toMatchObject({ type: 'success' });
  for (const target of targets)
    for (const { email } of [stranger, member])
      expect(
        (await search(workspace.id, headers, email, target)).people
      ).toEqual([]);

  for (const [place, id] of places) {
    for (const { email } of [stranger, member]) {
      const direct = await inviteTo(workspace.id, headers, place, id, {
        email,
      });
      expect(direct.status).toBe(403);
      expect(direct.body).not.toHaveProperty('token');
    }
    // A typed address gets the same link as an address without an account.
    // Nobody can open it with a suspended account.
    const link = await inviteTo(workspace.id, headers, place, id, {
      email: stranger.email,
      direct: false,
    });
    expect(link.body).toEqual({ type: 'invited', token: expect.any(String) });
    const accepted = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${place}-invitations/accept`,
      headers: strangerHeaders,
      payload: { token: link.body.token },
    });
    expect(accepted.statusCode).toBe(401);
  }
  const added = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${workspace.id}/users`,
    headers,
    payload: { users: [{ email: stranger.email, role: 'collaborator' }] },
  });
  expect(added.json()).toEqual({
    users: [],
    errors: [{ email: stranger.email, error: 'This person cannot be added.' }],
  });
  expect(await membership(workspace.id, stranger)).toBeUndefined();
  expect(jobs).not.toHaveBeenCalled();

  const operators = config.administration.operatorAccountIds;
  config.administration.operatorAccountIds = [accounts.admin.id];
  try {
    expect(
      await resumeAccount({
        accountId: stranger.id,
        actorId: accounts.admin.id,
      })
    ).toMatchObject({ type: 'success' });
  } finally {
    config.administration.operatorAccountIds = operators;
  }
  const resumed = await inviteTo(workspace.id, headers, 'page', own.pageId, {
    email: stranger.email,
  });
  expect(resumed.body).toEqual({ type: 'shared' });
  jobs.mockRestore();
});

it('does not show a guest the address in the name of who invited them', async () => {
  const fixture = await setup();
  const { tag, workspace, users, accounts } = fixture;
  const { owner, stranger, admin } = accounts;
  // Someone whose name was never set to anything but the address.
  await database
    .updateTable('accounts')
    .set({ name: owner.email })
    .where('id', '=', owner.id)
    .execute();
  const own = await ownPage(fixture, users.owner.id);
  const jobs = vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  const invited = await inviteTo(
    workspace.id,
    await headersFor(owner),
    'page',
    own.pageId,
    { email: stranger.email }
  );
  expect(invited.status).toBe(200);
  jobs.mockRestore();
  const guest = await membership(workspace.id, stranger);

  const sync = async (account: SelectAccount) =>
    app.inject({
      method: 'POST',
      url: '/client/v1/accounts/sync',
      headers: await headersFor(account),
    });
  const synced = await sync(stranger);
  expect(synced.json().workspaces[0].user.invitedBy).toBe(`owner.${tag}`);
  expect(synced.body).not.toContain(owner.email);

  const sent = vi.spyOn(emailService, 'sendEmail').mockResolvedValue(undefined);
  const { email, web } = config;
  config.email = { enabled: true } as typeof email;
  config.web = { protocol: 'https', domain: 'app.example.com' } as typeof web;
  try {
    await sendWorkspaceInvitationEmail(guest!.id);
    expect(sent.mock.calls[0]![0]).toMatchObject({ to: stranger.email });
    expect(JSON.stringify(sent.mock.calls)).toContain(`owner.${tag} invited`);
    expect(JSON.stringify(sent.mock.calls)).not.toContain(owner.email);
  } finally {
    config.email = email;
    config.web = web;
    sent.mockRestore();
  }

  // Someone who sees addresses in the Workspace sees the name as it is.
  await database
    .updateTable('users')
    .set({ created_by: owner.id })
    .where('id', '=', users.admin.id)
    .execute();
  expect((await sync(admin)).json().workspaces[0].user.invitedBy).toBe(
    owner.email
  );
});

it('gives a guest who manages a page no addresses when inviting', async () => {
  const fixture = await setup();
  const { tag, workspace, users, accounts } = fixture;
  const own = await ownPage(fixture, users.guest.id);
  const headers = await headersFor(accounts.guest);
  for (const target of [
    { type: 'page', id: own.pageId },
    { type: 'space', id: own.spaceId },
    { type: 'workspace' },
  ] as const) {
    const found = await search(workspace.id, headers, tag, target);
    expect(found).toMatchObject({ status: 404, people: undefined });
  }
  const shared = await inviteTo(workspace.id, headers, 'page', own.pageId, {
    email: accounts.member.email,
    direct: false,
  });
  expect(shared.body).toEqual({ type: 'shared' });
  for (const direct of [true, false]) {
    const refused = await inviteTo(workspace.id, headers, 'page', own.pageId, {
      email: accounts.stranger.email,
      direct,
    });
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).not.toContain('@');
  }
  const list = await app.inject({
    method: 'GET',
    url: `/client/v1/workspaces/${workspace.id}/page-shares/${own.pageId}/viewers`,
    headers,
  });
  expect(list.statusCode).toBe(200);
  expect(list.json().viewers).toHaveLength(1);
  expect(list.body).not.toContain('@');
});
