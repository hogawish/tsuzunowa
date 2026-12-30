import { afterAll, afterEach, expect, it } from 'vitest';

import type {
  AccessAttention,
  AccessHistoryPage,
  AccessItem,
  AccessItemReport,
  AccessPerson,
  AccessPersonReport,
} from '@colanode/core';
import { generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { createNode } from '@colanode/server/lib/nodes';

import { createRequest, createTeam, signIn } from '../helpers/access';
import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createPageNode,
  createSpaceNode,
  createUser,
} from '../helpers/seed';

const app = buildTestApp();
const request = createRequest(app, '10.61');
const operators = config.administration.operatorAccountIds;
afterEach(() => {
  config.administration.operatorAccountIds = operators;
});
afterAll(() => app.close());

const server = '/client/v1/accounts/server-administration/access';

/**
 * The owner's space holds a shared page with a page inside its folder. The
 * administrator has a space of their own that the owner cannot open.
 */
const setup = async () => {
  const team = await createTeam([
    'owner',
    'admin',
    'collaborator',
    'guest',
  ] as const);
  const { workspaceId, people } = team;
  const base = `/client/v1/workspaces/${workspaceId}`;
  const place = { workspaceId, userId: people.owner.userId };
  const space = await createSpaceNode({ ...place, name: 'Open space' });
  const page = await createPageNode({
    ...place,
    rootId: space,
    parentId: space,
    name: 'Shared page',
  });
  const folder = generateId(IdType.Folder);
  await createNode({
    ...place,
    nodeId: folder,
    rootId: space,
    attributes: { type: 'folder', name: 'Folder', parentId: page },
  });
  const inFolder = await createPageNode({
    ...place,
    rootId: space,
    parentId: folder,
    name: 'Page in a folder',
  });
  const nested = await createPageNode({
    ...place,
    rootId: space,
    parentId: page,
    name: 'Nested page',
  });
  const unshared = await createPageNode({
    ...place,
    rootId: space,
    parentId: space,
    name: 'Unshared page',
  });
  const secret = await createSpaceNode({
    workspaceId,
    userId: people.admin.userId,
    name: 'Secret space',
  });
  const secretPage = await createPageNode({
    workspaceId,
    userId: people.admin.userId,
    rootId: secret,
    parentId: secret,
    name: 'Secret page',
  });
  const manage = (payload: object) =>
    request(people.owner.headers, 'POST', `${base}/groups/manage`, payload);
  const group = async (name: string, userId: string) => {
    const { groupId } = (
      await manage({ action: 'create', name, description: '' })
    ).json();
    await manage({ action: 'member.add', groupId, targetUserId: userId });
    return groupId as string;
  };
  return {
    workspaceId,
    base,
    ...people,
    space,
    page,
    inFolder,
    nested,
    unshared,
    secret,
    secretPage,
    manage,
    group,
  };
};
type Fixture = Awaited<ReturnType<typeof setup>>;

const share = (f: Fixture, viewerId: string, folders = false) =>
  database
    .insertInto('page_shares')
    .values({
      page_id: f.page,
      viewer_id: viewerId,
      include_folder_descendants: folders,
    })
    .execute();

const read = async <T>(
  headers: Record<string, string>,
  url: string
): Promise<T> => (await request(headers, 'GET', url)).json();

it('agrees with what the page itself allows, for everyone and every page', async () => {
  const f = await setup();
  await share(f, f.guest.userId, true);
  const pageGroup = await f.group('Page group', f.collaborator.userId);
  await f.manage({
    action: 'grant.set',
    groupId: pageGroup,
    targetId: f.page,
    role: 'editor',
  });
  const spaceGroup = await f.group('Space group', f.collaborator.userId);

  const compare = async () => {
    const seen: Record<string, boolean[]> = {};
    for (const id of [f.page, f.inFolder, f.nested, f.unshared, f.secretPage]) {
      const report = await read<AccessItemReport>(
        f.owner.headers,
        `${f.base}/access/items/${id}`
      );
      seen[id] = [];
      for (const person of [f.owner, f.admin, f.collaborator, f.guest]) {
        const opened = await app.inject({
          url: `${f.base}/page-shares/${id}`,
          headers: person.headers,
        });
        const listed = report.people.find(
          (entry) => entry.person.userId === person.userId
        );
        expect(!!listed, `${id} ${person.account.name}`).toBe(
          opened.statusCode === 200
        );
        if (listed)
          expect(['admin', 'editor'].includes(listed.role)).toBe(
            opened.json().canEdit
          );
        expect(listed?.reasons ?? []).not.toContainEqual({ via: 'other' });
        seen[id].push(!!listed);
      }
    }
    return seen;
  };
  // Owner, administrator, member, guest.
  expect(await compare()).toEqual({
    [f.page]: [true, false, true, true],
    [f.inFolder]: [true, false, false, true],
    [f.nested]: [true, false, true, true],
    [f.unshared]: [true, false, false, false],
    [f.secretPage]: [false, true, false, false],
  });

  await f.manage({
    action: 'grant.set',
    groupId: spaceGroup,
    targetId: f.space,
    role: 'viewer',
  });
  await database
    .updateTable('users')
    .set({ role: 'none' })
    .where('id', '=', f.guest.userId)
    .execute();
  expect(await compare()).toMatchObject({
    [f.unshared]: [true, false, true, false],
    [f.inFolder]: [true, false, true, false],
  });
});

it('explains why each person can open each thing', async () => {
  const f = await setup();
  await share(f, f.guest.userId, true);
  const groupId = await f.group('Readers', f.guest.userId);
  await f.manage({
    action: 'grant.set',
    groupId,
    targetId: f.space,
    role: 'viewer',
  });
  const people = await read<{ people: AccessPerson[] }>(
    f.owner.headers,
    `${f.base}/access/people`
  );
  expect(people.people.map((person) => person.role).sort()).toEqual([
    'admin',
    'collaborator',
    'guest',
    'owner',
  ]);
  const report = await read<AccessPersonReport>(
    f.owner.headers,
    `${f.base}/access/people/${f.guest.userId}`
  );
  const group = {
    via: 'group',
    role: 'viewer',
    groupId,
    groupName: 'Readers',
  };
  expect(report.items).toEqual([
    {
      item: { id: f.space, type: 'space', name: 'Open space' },
      role: 'viewer',
      reasons: [group],
    },
    {
      item: { id: f.page, type: 'page', name: 'Shared page' },
      role: 'viewer',
      reasons: [
        group,
        {
          via: 'share',
          role: 'viewer',
          page: { id: f.page, type: 'page', name: 'Shared page' },
          includesFolders: true,
        },
      ],
    },
  ]);
  const inFolder = await read<AccessItemReport>(
    f.owner.headers,
    `${f.base}/access/items/${f.inFolder}`
  );
  expect(
    inFolder.people.find((entry) => entry.person.userId === f.guest.userId)
      ?.reasons
  ).toContainEqual({
    via: 'share',
    role: 'viewer',
    page: { id: f.page, type: 'page', name: 'Shared page' },
    includesFolders: true,
  });
  const space = await read<AccessItemReport>(
    f.owner.headers,
    `${f.base}/access/items/${f.space}`
  );
  expect(space.people.map((entry) => entry.person.userId).sort()).toEqual(
    [f.owner.userId, f.guest.userId].sort()
  );
});

it('withholds the names of what the reader cannot open', async () => {
  const f = await setup();
  const operator = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  const hidden = { id: f.secret, type: 'space', name: null, hidden: true };
  const urls = [
    'items',
    `items/${f.secret}`,
    `items/${f.secretPage}`,
    `people/${f.admin.userId}`,
    'attention',
    'history',
    'export/history',
    'export/access',
    'export/attention',
  ];
  for (const url of urls) {
    const { body } = await request(
      f.owner.headers,
      'GET',
      `${f.base}/access/${url}`
    );
    expect(body, url).not.toContain('Secret');
  }
  const items = await read<{ items: AccessItem[] }>(
    f.owner.headers,
    `${f.base}/access/items`
  );
  expect(items.items).toContainEqual(hidden);
  // The person who can open it sees its name.
  const own = await read<{ items: AccessItem[] }>(
    f.admin.headers,
    `${f.base}/access/items`
  );
  expect(own.items).toContainEqual({
    id: f.secret,
    type: 'space',
    name: 'Secret space',
  });
  // An operator is not a member here, so no name at all.
  const operatorHeaders = await signIn(operator.id);
  for (const url of urls) {
    const { body } = await request(
      operatorHeaders,
      'GET',
      `${server}/${url}?workspaceId=${f.workspaceId}`
    );
    expect(body, url).not.toMatch(/Secret|Open space|Shared page/);
  }
});

it('serves only administrators of the workspace, and server operators', async () => {
  const f = await setup();
  const other = await createTeam(['owner'] as const);
  const operator = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  const key = (
    await request(f.owner.headers, 'POST', '/client/v1/accounts/agent-keys', {
      workspaceId: f.workspaceId,
      name: 'Key',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      scopes: { [f.space]: 'read' },
    })
  ).json().token;
  const agent = buildAuthHeader(key);
  const paths = [
    'history',
    'people',
    `people/${f.owner.userId}`,
    'items',
    `items/${f.space}`,
    'attention',
    'export/history',
    'export/access',
    'export/attention',
  ];
  for (const path of paths) {
    const url = `${f.base}/access/${path}`;
    for (const { headers } of [f.owner, f.admin])
      await request(headers, 'GET', url, undefined, 200);
    for (const headers of [
      f.collaborator.headers,
      f.guest.headers,
      other.people.owner.headers,
    ])
      await request(headers, 'GET', url, undefined, 403);
    await request(agent, 'GET', url, undefined, 401);
    await request({}, 'GET', url, undefined, 401);

    // Being an owner somewhere does not open the server-wide view.
    const wide = `${server}/${path}?workspaceId=${f.workspaceId}`;
    await request(await signIn(operator.id), 'GET', wide, undefined, 200);
    for (const { headers } of [f.owner, f.admin, f.collaborator, f.guest])
      await request(headers, 'GET', wide, undefined, 403);
    await request(agent, 'GET', wide, undefined, 401);
  }
  await request(f.owner.headers, 'GET', `${server}/workspaces`, undefined, 403);

  // A workspace administrator cannot reach over to another workspace.
  const history = await read<AccessHistoryPage>(
    f.owner.headers,
    `${f.base}/access/history?workspaceId=${other.workspaceId}`
  );
  expect(
    history.entries.every((entry) => entry.workspace?.id === f.workspaceId)
  ).toBe(true);
  for (const path of [`items/${f.space}`, `people/${f.owner.userId}`])
    await request(
      other.people.owner.headers,
      'GET',
      `/client/v1/workspaces/${other.workspaceId}/access/${path}`,
      undefined,
      404
    );
  // Nothing here can be written.
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE'] as const)
    await request(
      f.owner.headers,
      method,
      `${f.base}/access/history`,
      method === 'DELETE' ? undefined : {},
      404
    );
});

it('pages and filters the history', async () => {
  const f = await setup();
  for (let index = 0; index < 30; index++)
    for (const role of ['admin', 'guest'])
      await request(
        f.owner.headers,
        'PATCH',
        `${f.base}/users/${f.guest.userId}/role`,
        { role }
      );
  const url = `${f.base}/access/history?kind=workspace_role&subject=${f.guest.userId}`;
  const first = await read<AccessHistoryPage>(f.owner.headers, url);
  expect(first.entries).toHaveLength(50);
  expect(first.entries[0]).toMatchObject({
    actor: { type: 'account', name: 'The owner' },
    subject: { type: 'user', name: 'The guest' },
    before: { role: 'admin' },
    after: { role: 'guest' },
  });
  expect(new Date(first.recordedSince).getTime()).toBeLessThan(Date.now());
  const second = await read<AccessHistoryPage>(
    f.owner.headers,
    `${url}&before=${first.nextBefore}`
  );
  // The 60 changes, and joining.
  expect(second.entries).toHaveLength(11);
  expect(second.nextBefore).toBeNull();
  await request(
    f.owner.headers,
    'GET',
    `${f.base}/access/history?before=x`,
    undefined,
    400
  );
});

it('points out what deserves a second look', async () => {
  const f = await setup();
  await share(f, f.guest.userId);
  const leaver = await createAccount({ name: 'Leaver' });
  const removed = await createUser({
    workspaceId: f.workspaceId,
    account: leaver,
    role: 'none',
  });
  await share(f, removed.id);
  await database
    .updateTable('devices')
    .set({
      synced_at: new Date(),
      token_generated_at: new Date(Date.now() - 200 * 86_400_000),
    })
    .where('account_id', '=', f.owner.account.id)
    .execute();
  await database
    .deleteFrom('devices')
    .where('account_id', '=', f.admin.account.id)
    .execute();
  const issue = async (name: string) =>
    (
      await request(f.owner.headers, 'POST', '/client/v1/accounts/agent-keys', {
        workspaceId: f.workspaceId,
        name,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: { [f.space]: 'read' },
      })
    ).json().id as string;
  const [stale, revoked] = [await issue('Stale'), await issue('Revoked')];
  await issue('Fresh');
  await database
    .updateTable('agent_keys')
    .set({ last_used_at: new Date(Date.now() - 100 * 86_400_000) })
    .where('id', '=', stale)
    .execute();
  await request(
    f.owner.headers,
    'DELETE',
    `/client/v1/accounts/agent-keys/${revoked}`
  );
  await request(
    f.owner.headers,
    'PATCH',
    `${f.base}/users/${f.collaborator.userId}/role`,
    { role: 'admin' }
  );

  const report = await read<AccessAttention>(
    f.owner.headers,
    `${f.base}/access/attention`
  );
  expect(report.guests).toHaveLength(1);
  expect(report.guests[0]!.items.map(({ item }) => item.id)).toEqual([f.page]);
  expect(
    Object.fromEntries(report.admins.map((admin) => [admin.name, admin.unused]))
  ).toEqual({
    'The owner': false,
    'The admin': true,
    'The collaborator': false,
  });
  expect(report.keys.map((key) => [key.name, key.unused])).toEqual([
    ['Stale', true],
    ['Fresh', false],
  ]);
  expect(report.openShares).toEqual([
    {
      page: { id: f.page, type: 'page', name: 'Shared page' },
      subject: { type: 'user', id: f.guest.userId, name: 'The guest' },
      role: 'viewer',
      includesFolders: false,
    },
  ]);
  // Not the people who made the workspace's spaces themselves.
  expect(
    report.recentStrong.filter((entry) => entry.kind === 'space_access')
  ).toEqual([]);
  expect(report.recentStrong[0]).toMatchObject({
    kind: 'workspace_role',
    subject: { name: 'The collaborator' },
    after: { role: 'admin' },
  });
});

it('does not count suspended people among those who can open something', async () => {
  const f = await setup();
  await share(f, f.guest.userId);
  await f.manage({
    action: 'grant.set',
    groupId: await f.group('Readers', f.admin.userId),
    targetId: f.space,
    role: 'viewer',
  });
  const operator = await createAccount({ name: 'Operator' });
  const other = await createAccount({ name: 'Other operator' });
  config.administration.operatorAccountIds = [operator.id, other.id];
  const headers = await signIn(operator.id);
  const set = async (action: 'suspend' | 'resume') => {
    for (const id of [f.guest.account.id, f.admin.account.id, other.id])
      await request(
        headers,
        'POST',
        `/client/v1/accounts/server-administration/accounts/${id}/${action}`,
        {}
      );
  };
  const look = async () => {
    const [people, space, page, guest, attention, whole] = await Promise.all([
      read<{ people: AccessPerson[] }>(
        f.owner.headers,
        `${f.base}/access/people`
      ),
      read<AccessItemReport>(
        f.owner.headers,
        `${f.base}/access/items/${f.space}`
      ),
      read<AccessItemReport>(
        f.owner.headers,
        `${f.base}/access/items/${f.page}`
      ),
      read<AccessPersonReport>(
        f.owner.headers,
        `${f.base}/access/people/${f.guest.userId}`
      ),
      read<AccessAttention>(f.owner.headers, `${f.base}/access/attention`),
      read<AccessAttention>(headers, `${server}/attention`),
    ]);
    const names = (report: AccessItemReport) =>
      report.people.map(({ person }) => person.name);
    return {
      suspended: people.people
        .filter((person) => person.suspended)
        .map((person) => person.name),
      active: people.people
        .filter((person) => person.canEnter)
        .map((person) => person.name),
      space: names(space),
      page: names(page),
      guest: guest.items.length,
      guests: attention.guests.length,
      admins: attention.admins.map((admin) => admin.name),
      shares: attention.openShares.length,
      operators: whole.admins.map((admin) => admin.name),
    };
  };
  const everyone = {
    suspended: [],
    active: ['The admin', 'The collaborator', 'The guest', 'The owner'],
    space: ['The admin', 'The owner'],
    page: ['The admin', 'The guest', 'The owner'],
    guest: 1,
    guests: 1,
    admins: ['The admin', 'The owner'],
    shares: 1,
    operators: ['Operator', 'Other operator'],
  };
  expect(await look()).toEqual(everyone);

  await set('suspend');
  expect(await look()).toEqual({
    suspended: ['The admin', 'The guest'],
    active: ['The collaborator', 'The owner'],
    space: ['The owner'],
    page: ['The owner'],
    guest: 0,
    guests: 0,
    admins: ['The owner'],
    shares: 0,
    operators: ['Operator'],
  });
  const history = await read<AccessHistoryPage>(
    headers,
    `${server}/history?kind=account_status&subject=${f.guest.account.id}`
  );
  expect(history.entries[0]).toMatchObject({
    actor: { name: 'Operator' },
    subject: { name: 'The guest' },
    before: { status: 'active' },
    after: { status: 'suspended' },
  });

  await set('resume');
  expect(await look()).toEqual(everyone);
});

it('exports CSV that a spreadsheet will not run', async () => {
  const f = await setup();
  await database
    .updateTable('users')
    .set({ custom_name: '=HYPERLINK("https://example.com")' })
    .where('id', '=', f.guest.userId)
    .execute();
  await share(f, f.guest.userId);
  const response = await request(
    f.owner.headers,
    'GET',
    `${f.base}/access/export/access`
  );
  expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
  expect(response.headers['content-disposition']).toMatch(
    /^attachment; filename="current-access-\d{4}-\d\d-\d\d\.csv"$/
  );
  expect(response.body).toContain(`"'=HYPERLINK(""https://example.com"")"`);
  expect(response.body).toContain('Shared page');
});

it('keeps role values in CSV files and adds the names shown in the app', async () => {
  const f = await setup();
  await share(f, f.collaborator.userId);
  const lines = async (file: string) =>
    (
      await request(f.owner.headers, 'GET', `${f.base}/access/export/${file}`)
    ).body.split('\r\n');

  const access = await lines('access');
  expect(access[0]).toContain(
    'Workspace role,Item type,Item ID,Item name,Access,Reasons,Workspace role (name),Access (name)'
  );
  const row = (email: string) => access.find((line) => line.includes(email));
  expect(row(f.owner.account.email)).toContain(`,owner,space,${f.space},`);
  expect(row(f.owner.account.email)).toMatch(
    /,admin,Added directly \(Space admin\),Owner,Space admin$/
  );
  expect(row(f.collaborator.account.email)).toMatch(
    /,collaborator,page,.*,viewer,Page share Shared page \(Viewer\),Member,Viewer$/
  );

  const history = await lines('history?kind=workspace_role');
  expect(history[0]).toMatch(
    /,Reason,Role before \(name\),Role after \(name\)$/
  );
  const joined = history.find((line) =>
    line.includes(f.collaborator.account.email)
  );
  expect(joined).toContain('""role"": ""collaborator""'.replace(': ', ':'));
  expect(joined).toMatch(/,,Member$/);

  const attention = await lines('attention');
  expect(attention[0]).toMatch(/,Access,Details,Access \(name\)$/);
  expect(
    attention.find((line) => line.startsWith('Administrator,The admin'))
  ).toMatch(/,admin,Last active: .*,Admin$/);
  expect(
    attention.find((line) => line.startsWith('Space with one active admin'))
  ).toMatch(/,admin,,Space admin$/);
});
