import { sql } from 'kysely';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

import {
  type AccessAttention,
  type AccessHistoryPage,
  type AccessItemReport,
  AccountStatus,
  generateId,
  IdType,
  type SpaceAdminRecord,
  type SpaceAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { createNode } from '@colanode/server/lib/nodes';

import {
  createRequest,
  createTeam,
  recordedBy,
  signIn,
} from '../helpers/access';
import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createPageNode,
  createSpaceNode,
  createUser,
} from '../helpers/seed';

const lost = vi.hoisted(() => ({ reason: false }));
vi.mock('@colanode/server/lib/change-actor', async (original) => {
  const actual =
    await original<typeof import('@colanode/server/lib/change-actor')>();
  return {
    ...actual,
    setTransactionReason: async (
      ...args: Parameters<typeof actual.setTransactionReason>
    ) => {
      if (!lost.reason) await actual.setTransactionReason(...args);
    },
  };
});

const app = buildTestApp();
const request = createRequest(app, '10.62');
const operators = config.administration.operatorAccountIds;
afterEach(() => {
  config.administration.operatorAccountIds = operators;
  lost.reason = false;
});
afterAll(() => app.close());

const server = '/client/v1/accounts/server-administration/access';
const why = 'Its only administrator has left';

/** A space that only the collaborator can open. */
const setup = async () => {
  const { workspaceId, people } = await createTeam([
    'owner',
    'admin',
    'collaborator',
    'guest',
  ] as const);
  const space = await createSpaceNode({
    workspaceId,
    userId: people.collaborator.userId,
    name: 'Private plans',
  });
  const page = await createPageNode({
    workspaceId,
    userId: people.collaborator.userId,
    rootId: space,
    parentId: space,
    name: 'A page inside',
  });
  const base = `/client/v1/workspaces/${workspaceId}`;
  return {
    workspaceId,
    base,
    space,
    page,
    url: `${base}/space-admins/${space}`,
    ...people,
  };
};

const collaborators = async (space: string) =>
  (
    (
      await database
        .selectFrom('nodes')
        .select('attributes')
        .where('id', '=', space)
        .executeTakeFirstOrThrow()
    ).attributes as SpaceAttributes
  ).collaborators;

const written = async (space: string) => ({
  collaborators: await collaborators(space),
  updates: (
    await database
      .selectFrom('node_updates')
      .select('id')
      .where('node_id', '=', space)
      .execute()
  ).length,
  collaborations: (
    await database
      .selectFrom('collaborations')
      .select(['collaborator_id', 'role'])
      .where('node_id', '=', space)
      .orderBy('collaborator_id')
      .execute()
  ).length,
});

const anotherOwner = async (workspaceId: string, name: string) => {
  const account = await createAccount({ name });
  const user = await createUser({ workspaceId, account, role: 'owner' });
  return { account, userId: user.id, headers: await signIn(account.id) };
};

it('makes an owner administrator and records who, when, where and why', async () => {
  const f = await setup();
  const pageUrl = `${f.base}/bodies/${f.page}`;
  await request(f.owner.headers, 'GET', pageUrl, undefined, 404);
  const entries = await recordedBy(() =>
    request(f.owner.headers, 'POST', f.url, { reason: `  ${why} ` }, 204)
  );
  expect(entries).toEqual([
    {
      workspace_id: f.workspaceId,
      actor_type: 'account',
      actor_account_id: f.owner.account.id,
      actor_key_id: null,
      actor_source: null,
      kind: 'space_access',
      action: 'added',
      subject_type: 'user',
      subject_id: f.owner.userId,
      subject_account_id: f.owner.account.id,
      target_type: 'space',
      target_id: f.space,
      before: null,
      after: { role: 'admin' },
      reason: why,
    },
  ]);
  expect(await collaborators(f.space)).toEqual({
    [f.collaborator.userId]: 'admin',
    [f.owner.userId]: 'admin',
  });
  const synced = await database
    .selectFrom('collaborations')
    .select('role')
    .where('node_id', '=', f.space)
    .where('collaborator_id', '=', f.owner.userId)
    .executeTakeFirstOrThrow();
  expect(synced.role).toBe('admin');

  // Once is enough. The second attempt leaves no second entry.
  expect(
    await recordedBy(() =>
      request(f.owner.headers, 'POST', f.url, { reason: 'Again' }, 409)
    )
  ).toEqual([]);
});

it('lifts an owner who could only read the space', async () => {
  const f = await setup();
  const space = await createNodeSpace(f.workspaceId, f.collaborator.userId, {
    [f.collaborator.userId]: 'admin',
    [f.owner.userId]: 'viewer',
  });
  const [entry] = await recordedBy(() =>
    request(
      f.owner.headers,
      'POST',
      `${f.base}/space-admins/${space}`,
      { reason: why },
      204
    )
  );
  expect(entry).toMatchObject({
    action: 'changed',
    before: { role: 'viewer' },
    after: { role: 'admin' },
    reason: why,
  });
});

const createNodeSpace = async (
  workspaceId: string,
  userId: string,
  collaborators: SpaceAttributes['collaborators'],
  type: 'space' | 'chat' = 'space'
) => {
  const id = generateId(type === 'space' ? IdType.Space : IdType.Chat);
  await createNode({
    nodeId: id,
    rootId: id,
    workspaceId,
    userId,
    attributes:
      type === 'space'
        ? { type, name: 'Made', visibility: 'private', collaborators }
        : { type, collaborators },
  });
  return id;
};

it('refuses everyone but an owner who signed in themselves', async () => {
  const f = await setup();
  const other = await createTeam(['owner'] as const);
  const operator = await createAccount();
  config.administration.operatorAccountIds = [operator.id, f.admin.account.id];
  const own = await createSpaceNode({
    workspaceId: f.workspaceId,
    userId: f.owner.userId,
  });
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const agentKey = (
    await request(f.owner.headers, 'POST', '/client/v1/accounts/agent-keys', {
      workspaceId: f.workspaceId,
      name: 'Key',
      expiresAt,
      scopes: { [own]: 'write' },
    })
  ).json().token;
  const managementKey = (
    await request(
      f.owner.headers,
      'POST',
      '/client/v1/accounts/agent-management-keys',
      {
        name: 'Manager',
        workspaceId: f.workspaceId,
        purpose: 'access',
        expiresAt,
      }
    )
  ).json().token;
  const before = await written(f.space);
  const entries = await recordedBy(async () => {
    for (const [headers, status] of [
      [f.admin.headers, 403],
      [f.collaborator.headers, 403],
      [f.guest.headers, 403],
      [await signIn(operator.id), 403],
      [other.people.owner.headers, 403],
      [buildAuthHeader(agentKey), 401],
      [buildAuthHeader(managementKey), 401],
      [{}, 401],
    ] as const)
      await request(headers, 'POST', f.url, { reason: why }, status);
    // The keys have their own entrance, which has no such door.
    for (const key of [agentKey, managementKey])
      await request(
        buildAuthHeader(key),
        'POST',
        `/agent/v1/workspaces/${f.workspaceId}/space-admins/${f.space}`,
        { reason: why },
        404
      );
    // Nor does a management key let its owner add themselves.
    await request(
      buildAuthHeader(managementKey),
      'PATCH',
      `/agent/v1/administration/workspaces/${f.workspaceId}/spaces/${f.space}/members/${f.owner.userId}`,
      { role: 'admin' },
      403
    );
  });
  expect(entries).toEqual([]);
  expect(await written(f.space)).toEqual(before);
});

it('needs a reason', async () => {
  const f = await setup();
  for (const body of [
    {},
    { reason: '' },
    { reason: ' \n　' },
    { reason: 'x'.repeat(501) },
    { reason: null },
  ])
    await request(f.owner.headers, 'POST', f.url, body, 400);
  expect(await collaborators(f.space)).not.toHaveProperty(f.owner.userId);
});

it('is only for spaces of this workspace, never for chats or pages', async () => {
  const f = await setup();
  const other = await setup();
  const chat = await createNodeSpace(
    f.workspaceId,
    f.collaborator.userId,
    { [f.collaborator.userId]: 'editor', [f.guest.userId]: 'editor' } as never,
    'chat'
  );
  for (const id of [chat, f.page, other.space, generateId(IdType.Space)]) {
    const entries = await recordedBy(() =>
      request(
        f.owner.headers,
        'POST',
        `${f.base}/space-admins/${id}`,
        { reason: why },
        404
      )
    );
    expect(entries).toEqual([]);
  }
  const report: AccessItemReport = (
    await request(f.owner.headers, 'GET', `${f.base}/access/items/${chat}`)
  ).json();
  expect(report.canBecomeAdmin).toBe(false);
});

it('offers it to owners who are not administrator yet, without the name', async () => {
  const f = await setup();
  const url = `${f.base}/access/items/${f.space}`;
  const read = async (headers: Record<string, string>, at = url) =>
    (await request(headers, 'GET', at)).json() as AccessItemReport;
  const before = await read(f.owner.headers);
  expect(before).toMatchObject({
    canBecomeAdmin: true,
    item: { id: f.space, type: 'space', name: null, hidden: true },
  });
  expect(before.people.map(({ person }) => person.userId)).toEqual([
    f.collaborator.userId,
  ]);
  expect((await read(f.admin.headers)).canBecomeAdmin).toBe(false);
  // The server-wide view offers it to no one, not even to an owner.
  config.administration.operatorAccountIds = [f.owner.account.id];
  expect(
    await read(
      f.owner.headers,
      `${server}/items/${f.space}?workspaceId=${f.workspaceId}`
    )
  ).toMatchObject({ canBecomeAdmin: false, item: { name: null } });

  await request(f.owner.headers, 'POST', f.url, { reason: why }, 204);
  expect(await read(f.owner.headers)).toMatchObject({
    canBecomeAdmin: false,
    item: { name: 'Private plans' },
  });
});

it('shows the reason to administrators of the space and to owners only', async () => {
  const f = await setup();
  const second = await anotherOwner(f.workspaceId, 'Second owner');
  const operator = await createAccount();
  await request(f.owner.headers, 'POST', f.url, { reason: why }, 204);

  const reasonIn = async (
    headers: Record<string, string>,
    base = `${f.base}/access`,
    query = '?'
  ) => {
    const { body } = await request(
      headers,
      'GET',
      `${base}/history${query}kind=space_access`
    );
    const entry = (JSON.parse(body) as AccessHistoryPage).entries.find(
      ({ target, reason }) => target?.id === f.space && reason
    );
    return { reason: entry?.reason, leaked: body.includes(why) };
  };
  const shown = { reason: { text: why }, leaked: true };
  const withheld = { reason: { text: null }, leaked: false };

  expect(await reasonIn(f.owner.headers)).toEqual(shown);
  expect(await reasonIn(second.headers)).toEqual(shown);
  expect(await reasonIn(f.admin.headers)).toEqual(withheld);
  // Server administration never shows it, whoever asks.
  config.administration.operatorAccountIds = [
    operator.id,
    f.owner.account.id,
    f.admin.account.id,
  ];
  for (const headers of [
    await signIn(operator.id),
    f.owner.headers,
    f.admin.headers,
  ])
    for (const query of ['?', `?workspaceId=${f.workspaceId}&`])
      expect(await reasonIn(headers, server, query)).toEqual(withheld);

  // The other reports hold the same entry, and the files get passed on.
  for (const path of ['attention', 'export/attention', 'export/access'])
    expect(
      (await request(f.admin.headers, 'GET', `${f.base}/access/${path}`)).body,
      path
    ).not.toContain(why);
  for (const headers of [f.owner.headers, f.admin.headers]) {
    const { body } = await request(
      headers,
      'GET',
      `${f.base}/access/export/history?kind=space_access`
    );
    expect(body).toContain('Given');
    expect(body).not.toContain(why);
  }

  // The space's own record.
  const records = async (headers: Record<string, string>) =>
    (await request(headers, 'GET', f.url, undefined, 200)).json()
      .records as SpaceAdminRecord[];
  for (const headers of [
    f.owner.headers,
    second.headers,
    f.collaborator.headers,
  ])
    expect(await records(headers)).toEqual([
      {
        id: expect.any(String),
        occurredAt: expect.any(String),
        person: 'The owner',
        changedBy: 'The owner',
        before: null,
        after: 'admin',
        reason: why,
      },
    ]);
  for (const headers of [f.admin.headers, f.guest.headers])
    await request(headers, 'GET', f.url, undefined, 404);
  await request(await signIn(operator.id), 'GET', f.url, undefined, 403);

  // An administrator of the workspace who also administers the space may.
  await setRole(f, f.admin.userId, 'admin');
  expect(await reasonIn(f.admin.headers)).toEqual(shown);
  expect(await records(f.admin.headers)).toHaveLength(1);
  await setRole(f, f.admin.userId, 'editor');
  expect(await reasonIn(f.admin.headers)).toEqual(withheld);
  await request(f.admin.headers, 'GET', f.url, undefined, 404);
});

const setRole = (
  f: { space: string },
  userId: string,
  role: 'admin' | 'editor'
) =>
  database
    .updateTable('nodes')
    .set({
      attributes: sql`jsonb_set(attributes, ${sql.lit(`{collaborators,${userId}}`)}, ${JSON.stringify(role)}::jsonb)`,
    })
    .where('id', '=', f.space)
    .execute();

it('keeps what happened to the access afterwards, and nothing about others', async () => {
  const f = await setup();
  await request(f.owner.headers, 'POST', f.url, { reason: why }, 204);
  await setRole(f, f.admin.userId, 'editor');
  await database
    .updateTable('nodes')
    .set({
      attributes: sql`attributes #- ${sql.lit(`{collaborators,${f.owner.userId}}`)}`,
    })
    .where('id', '=', f.space)
    .execute();
  const records = (await request(f.collaborator.headers, 'GET', f.url)).json()
    .records as SpaceAdminRecord[];
  expect(
    records.map(({ person, before, after, reason }) => [
      person,
      before,
      after,
      reason,
    ])
  ).toEqual([
    ['The owner', 'admin', null, null],
    ['The owner', null, 'admin', why],
  ]);
});

it('takes two owners at the same time, and one owner only once', async () => {
  const f = await setup();
  const second = await anotherOwner(f.workspaceId, 'Second owner');
  const entries = await recordedBy(async () => {
    const answers = await Promise.all(
      [
        [f.owner.headers, 'First reason'],
        [second.headers, 'Second reason'],
        [f.owner.headers, 'First reason, twice'],
        [second.headers, 'Second reason, twice'],
      ].map(([headers, reason]) =>
        app.inject({
          method: 'POST',
          url: f.url,
          headers: headers as Record<string, string>,
          payload: { reason },
        })
      )
    );
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([
      204, 204, 409, 409,
    ]);
  });
  expect(await collaborators(f.space)).toEqual({
    [f.collaborator.userId]: 'admin',
    [f.owner.userId]: 'admin',
    [second.userId]: 'admin',
  });
  expect(entries).toHaveLength(2);
  for (const [person, reason] of [
    [f.owner, /^First/],
    [second, /^Second/],
  ] as const)
    expect(
      entries.find((entry) => entry.subject_id === person.userId)
    ).toMatchObject({
      actor_account_id: person.account.id,
      reason: expect.stringMatching(reason),
    });
});

it('checks again that they are an owner, after waiting for a role change', async () => {
  const f = await setup();
  let answer!: Promise<{ statusCode: number }>;
  await database.transaction().execute(async (tx) => {
    await tx
      .updateTable('users')
      .set({ role: 'admin' })
      .where('id', '=', f.owner.userId)
      .execute();
    answer = app
      .inject({
        method: 'POST',
        url: f.url,
        headers: f.owner.headers,
        payload: { reason: why },
      })
      .then((response) => response);
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect((await answer).statusCode).toBe(403);
  expect(await collaborators(f.space)).not.toHaveProperty(f.owner.userId);
});

it('gives no access when the record is incomplete', async () => {
  const f = await setup();
  const before = await written(f.space);
  lost.reason = true;
  expect(
    await recordedBy(() =>
      request(f.owner.headers, 'POST', f.url, { reason: why }, 500)
    )
  ).toEqual([]);
  expect(await written(f.space)).toEqual(before);
});

it('leaves no record when the access cannot be given', async () => {
  const f = await setup();
  const before = await written(f.space);
  // Fails for this space alone, after the entry has been written.
  await sql`
    CREATE FUNCTION test_refuse_collaboration() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END; $$`.execute(
    database
  );
  try {
    await sql`
      CREATE TRIGGER test_refuse_collaboration BEFORE INSERT ON collaborations
      FOR EACH ROW WHEN (NEW.node_id = ${sql.lit(f.space)})
      EXECUTE FUNCTION test_refuse_collaboration()`.execute(database);
    expect(
      await recordedBy(() =>
        request(f.owner.headers, 'POST', f.url, { reason: why }, 500)
      )
    ).toEqual([]);
    expect(await written(f.space)).toEqual(before);
  } finally {
    await sql`DROP FUNCTION test_refuse_collaboration() CASCADE`.execute(
      database
    );
  }
  await request(f.owner.headers, 'POST', f.url, { reason: why }, 204);
});

it('refuses an owner whose account is suspended', async () => {
  const f = await setup();
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Suspended })
    .where('id', '=', f.owner.account.id)
    .execute();
  const response = await app.inject({
    method: 'POST',
    url: f.url,
    headers: f.owner.headers,
    payload: { reason: why },
  });
  expect(response.statusCode).toBeGreaterThanOrEqual(401);
  expect(response.statusCode).toBeLessThan(404);
  expect(await collaborators(f.space)).not.toHaveProperty(f.owner.userId);
});

it('clears the warning about a space without an admin, and allows moves', async () => {
  const f = await setup();
  const { headers, userId } = f.owner;
  const elsewhere = await createSpaceNode({
    workspaceId: f.workspaceId,
    userId,
    name: 'Handbook',
  });
  await request(
    headers,
    'PATCH',
    `${f.base}/users/${f.collaborator.userId}/role`,
    {
      role: 'none',
    }
  );
  const warnings = async () =>
    (
      (await request(headers, 'GET', `${f.base}/access/attention`)).json()
        .spacesWithFewAdmins as AccessAttention['spacesWithFewAdmins']
    ).find(({ space }) => space.id === f.space);
  const move = (phase: 'preview' | 'apply', body: object, status?: number) =>
    request(headers, 'POST', `${f.base}/space-moves/${phase}`, body, status);
  const candidate = {
    nodeId: f.page,
    originalParentId: f.space,
    parentId: elsewhere,
  };

  expect(await warnings()).toMatchObject({
    space: { name: null, hidden: true },
    admin: null,
  });
  // Being an owner is not enough to move pages out of it.
  await move('preview', candidate, 403);

  await request(headers, 'POST', f.url, { reason: why }, 204);
  expect(await warnings()).toMatchObject({
    space: { name: 'Private plans' },
    admin: { userId },
  });
  const csv = (
    await request(headers, 'GET', `${f.base}/access/export/attention`)
  ).body;
  expect(csv).toContain('Space with one active admin');
  expect(csv).not.toContain('Space without an active admin');
  expect(csv).not.toContain(why);
  // Leaving now would bring the warning back, and is announced as such.
  const other = await anotherOwner(f.workspaceId, 'Second owner');
  const leaving = async () =>
    (
      await request(
        other.headers,
        'GET',
        `${f.base}/users/${userId}/previous-access`
      )
    ).json().spacesWithoutOtherAdmin;
  expect(await leaving()).toBe(2);
  await request(other.headers, 'POST', f.url, { reason: why }, 204);
  expect(await leaving()).toBe(1);
  expect(await warnings()).toBeUndefined();

  const { approval } = (await move('preview', candidate)).json();
  await move('apply', { candidate, shares: 'keep', approval });
  const { root_id: root } = await database
    .selectFrom('nodes')
    .select('root_id')
    .where('id', '=', f.page)
    .executeTakeFirstOrThrow();
  expect(root).toBe(elsewhere);
  expect(
    (await request(headers, 'GET', `${f.base}/space-admins/${f.space}`)).body
  ).toContain(why);
});
