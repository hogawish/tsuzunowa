// These tests count every operator of the server. Use a database of its own.
await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const url = new URL(process.env.POSTGRES_URL!);
  if (url.pathname !== '/colanode_test')
    throw new Error('Expected test database');
  const name = 'server_operators_' + process.pid;
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + name + '"');
  } finally {
    await admin.end();
  }
  url.pathname = '/' + name;
  process.env.POSTGRES_URL = url.toString();
});

import { sql } from 'kysely';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';

import {
  AccountStatus,
  ApiErrorCode,
  type ServerOperators,
} from '@colanode/core';
import { database, migrate } from '@colanode/server/data/database';
import type { SelectAccount } from '@colanode/server/data/schema';
import {
  resumeAccount,
  suspendAccount,
} from '@colanode/server/lib/account-suspension';
import { config } from '@colanode/server/lib/config';
import {
  addServerOperator,
  addServerOperatorByEmail,
  removeServerOperator,
} from '@colanode/server/lib/server-operator-changes';
import {
  lockServerOperators,
  readServerOperatorIds,
} from '@colanode/server/lib/server-operators';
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

type Headers = Record<string, string>;

const app = buildTestApp();
const base = '/client/v1/accounts/server-administration/operators';
const keysUrl = '/client/v1/accounts/agent-management-keys';
const proof = { currentPassword: 'password123' };
const original = {
  operators: config.administration.operatorAccountIds,
  google: config.account.google,
};
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();

let ada: SelectAccount;
let ben: SelectAccount;
let asAda: Headers;
let asBen: Headers;

const auth = async (accountId: string) =>
  buildAuthHeader((await createDevice({ accountId })).token);
const call = (
  headers: Headers,
  method: 'GET' | 'POST',
  url: string,
  payload?: object
) => app.inject({ method, url, headers, payload, remoteAddress: '127.0.0.8' });
const add = (headers: Headers, accountId: string, payload: object = proof) =>
  call(headers, 'POST', `${base}/add`, { accountId, ...payload });
const remove = (headers: Headers, accountId: string, payload: object = proof) =>
  call(headers, 'POST', `${base}/remove`, { accountId, ...payload });
const open = (headers: Headers) => call(headers, 'POST', `${base}/opened`);
const list = async (headers: Headers) =>
  (await call(headers, 'GET', base)).json<ServerOperators>().operators;
const appoint = (accountId: string, actorId: string | null = null) =>
  addServerOperator({ accountId, actorId });
const activeOperators = async () => {
  const ids = await readServerOperatorIds();
  return ids.length === 0
    ? []
    : database
        .selectFrom('accounts')
        .select('id')
        .where('id', 'in', ids)
        .where('status', '=', AccountStatus.Active)
        .execute();
};
const history = () =>
  database
    .selectFrom('access_history')
    .select([
      'actor_type',
      'actor_account_id',
      'actor_source',
      'action',
      'subject_id',
    ])
    .where('kind', '=', 'server_operator')
    .where('subject_id', 'in', [ada.id, ben.id])
    .orderBy('sequence')
    .execute();

beforeAll(migrate);
beforeEach(async () => {
  config.administration.operatorAccountIds = [];
  await database.deleteFrom('server_operators').execute();
  await database.deleteFrom('server_operator_visits').execute();
  ada = await createAccount({ name: 'Ada' });
  ben = await createAccount({ name: 'Ben' });
  asAda = await auth(ada.id);
  asBen = await auth(ben.id);
  await appoint(ada.id);
});
afterEach(async () => {
  vi.restoreAllMocks();
  config.administration.operatorAccountIds = original.operators;
  config.account.google = original.google;
  await database.deleteFrom('server_operators').execute();
});
afterAll(() => app.close());

it('hands the server over: add, see that they got in, remove', async () => {
  expect(await list(asAda)).toEqual([
    expect.objectContaining({
      id: ada.id,
      isSelf: true,
      fromConfiguration: false,
      addedBy: null,
      openedAt: null,
    }),
  ]);
  expect((await add(asAda, ben.id)).statusCode).toBe(200);
  const added = (await list(asAda)).find(({ id }) => id === ben.id);
  expect(added).toMatchObject({
    name: 'Ben',
    email: ben.email,
    status: AccountStatus.Active,
    isSelf: false,
    addedBy: 'Ada',
    addedAt: expect.any(String),
    openedAt: null,
  });

  expect((await open(asBen)).statusCode).toBe(204);
  const seen = (await list(asAda)).find(({ id }) => id === ben.id);
  expect(Date.now() - Date.parse(seen!.openedAt!)).toBeLessThan(60_000);

  expect((await remove(asBen, ada.id)).statusCode).toBe(200);
  expect(await readServerOperatorIds()).toEqual([ben.id]);
  expect((await call(asAda, 'GET', base)).statusCode).toBe(403);
  expect(
    (
      await call(
        asAda,
        'GET',
        '/client/v1/accounts/server-administration/usage'
      )
    ).statusCode
  ).toBe(403);

  expect(await history()).toEqual([
    {
      actor_type: 'unknown',
      actor_account_id: null,
      actor_source: null,
      action: 'added',
      subject_id: ada.id,
    },
    {
      actor_type: 'account',
      actor_account_id: ada.id,
      actor_source: null,
      action: 'added',
      subject_id: ben.id,
    },
    {
      actor_type: 'account',
      actor_account_id: ben.id,
      actor_source: null,
      action: 'removed',
      subject_id: ada.id,
    },
  ]);
});

it('forgets an earlier visit when somebody is added again', async () => {
  await appoint(ben.id);
  await open(asBen);
  await remove(asAda, ben.id);
  await appoint(ben.id);
  expect((await list(asAda)).find(({ id }) => id === ben.id)?.openedAt).toBe(
    null
  );
});

it('refuses people who are not operators, and changes nothing', async () => {
  const target = await createAccount();
  const workspace = await createWorkspace({ createdBy: ben.id });
  await createUser({ workspaceId: workspace.id, account: ben, role: 'owner' });
  for (const response of [
    await call(asBen, 'GET', base),
    await open(asBen),
    await add(asBen, target.id),
    await add(asBen, ben.id),
    await remove(asBen, ada.id),
  ])
    expect(response.statusCode).toBe(403);
  for (const response of [
    await call({}, 'GET', base),
    await add({}, target.id),
    await remove({}, ada.id),
  ])
    expect(response.statusCode).toBe(401);
  expect(await readServerOperatorIds()).toEqual([ada.id]);
});

it('refuses keys, also those of an operator', async () => {
  const workspace = await createWorkspace({ createdBy: ada.id });
  const member = await createUser({
    workspaceId: workspace.id,
    account: ada,
    role: 'owner',
  });
  const spaceId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
  const expiresAt = tomorrow();
  const issued = await Promise.all([
    call(asAda, 'POST', '/client/v1/accounts/agent-keys', {
      workspaceId: workspace.id,
      name: 'agent',
      scopes: { [spaceId]: 'write' },
      expiresAt,
    }),
    call(asAda, 'POST', keysUrl, {
      workspaceId: workspace.id,
      name: 'workspace',
      expiresAt,
    }),
    call(asAda, 'POST', keysUrl, {
      workspaceId: null,
      name: 'server',
      expiresAt,
    }),
  ]);
  for (const response of issued) {
    expect(response.statusCode).toBe(201);
    const key = buildAuthHeader(response.json().token);
    for (const attempt of [
      await call(key, 'GET', base),
      await open(key),
      await add(key, ben.id),
      await remove(key, ada.id),
    ])
      expect(attempt.statusCode).toBe(401);
  }
  expect(await readServerOperatorIds()).toEqual([ada.id]);
});

it('refuses an operator who is suspended', async () => {
  await appoint(ben.id);
  await suspendAccount({ accountId: ben.id, actorId: ada.id });
  expect((await add(asBen, ben.id)).statusCode).toBe(401);
  // As for a request that was let in just before the suspension.
  expect(await appoint((await createAccount()).id, ben.id)).toBe('denied');
  expect(
    await removeServerOperator({ accountId: ada.id, actorId: ben.id })
  ).toBe('denied');
  for (const response of [
    await call(asBen, 'GET', base),
    await open(asBen),
    await remove(asBen, ada.id),
  ])
    expect(response.statusCode).toBe(401);
  // The database gives a suspended account no new session either.
  await expect(createDevice({ accountId: ben.id })).rejects.toThrow(
    'account is suspended'
  );

  // They can still be removed, and then a resumed account manages nothing.
  expect((await remove(asAda, ben.id)).statusCode).toBe(200);
  await resumeAccount({ accountId: ben.id, actorId: ada.id });
  expect((await call(await auth(ben.id), 'GET', base)).statusCode).toBe(403);
});

it('asks the operator to prove who they are', async () => {
  await appoint(ben.id);
  const target = await createAccount();
  for (const change of [
    (payload: object) => add(asAda, target.id, payload),
    (payload: object) => remove(asAda, ben.id, payload),
  ]) {
    expect((await change({})).statusCode).toBe(400);
    const wrong = await change({ currentPassword: 'wrong' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().code).toBe(ApiErrorCode.CurrentPasswordIncorrect);
    expect((await change({ googleCode: 'code' })).statusCode).toBe(400);
  }
  expect((await readServerOperatorIds()).sort()).toEqual(
    [ada.id, ben.id].sort()
  );
});

it('limits how often a password can be tried', async () => {
  let status = 0;
  for (let attempt = 0; attempt < 30 && status !== 429; attempt++)
    status = (await add(asAda, ben.id, { currentPassword: 'wrong' }))
      .statusCode;
  expect(status).toBe(429);
  expect((await add(asAda, ben.id)).statusCode).toBe(429);
  expect(await readServerOperatorIds()).toEqual([ada.id]);
});

it('adds only accounts that can sign in, once', async () => {
  for (const status of [
    AccountStatus.Pending,
    AccountStatus.Unverified,
    AccountStatus.Suspended,
  ]) {
    const { id } = await createAccount({ status });
    expect((await add(asAda, id)).statusCode).toBe(409);
  }
  expect((await add(asAda, 'nobodyac')).statusCode).toBe(409);
  expect((await add(asAda, ada.id)).statusCode).toBe(409);
  expect(await readServerOperatorIds()).toEqual([ada.id]);
});

it('keeps the last operator who can sign in', async () => {
  const refused = await remove(asAda, ada.id);
  expect(refused.statusCode).toBe(409);
  expect(refused.json().message).toContain('last active');

  // A suspended operator does not count, and neither does an unknown one.
  await appoint(ben.id);
  await suspendAccount({ accountId: ben.id, actorId: ada.id });
  config.administration.operatorAccountIds = ['nobodyac'];
  expect((await remove(asAda, ada.id)).statusCode).toBe(409);

  await resumeAccount({ accountId: ben.id, actorId: ada.id });
  expect((await remove(asAda, ada.id)).statusCode).toBe(200);
  expect((await activeOperators()).map(({ id }) => id)).toEqual([ben.id]);
});

it('leaves operators in the configuration to the configuration', async () => {
  config.administration.operatorAccountIds = [ben.id];
  const listed = (await list(asAda)).find(({ id }) => id === ben.id);
  expect(listed).toMatchObject({ fromConfiguration: true, addedAt: null });
  const refused = await remove(asAda, ben.id);
  expect(refused.statusCode).toBe(409);
  expect(refused.json().message).toContain('configuration');
  expect((await add(asAda, ben.id)).statusCode).toBe(409);
  // They count as somebody who can take over.
  expect((await remove(asAda, ada.id)).statusCode).toBe(200);
  expect(await readServerOperatorIds()).toEqual([ben.id]);
});

it('ends the keys for the whole server for good', async () => {
  await appoint(ben.id);
  const workspace = await createWorkspace({ createdBy: ben.id });
  await createUser({ workspaceId: workspace.id, account: ben, role: 'owner' });
  const issue = (workspaceId: string | null) =>
    call(asBen, 'POST', keysUrl, {
      workspaceId,
      name: 'key',
      expiresAt: tomorrow(),
    });
  const [server, own] = [await issue(null), await issue(workspace.id)];
  const use = async (key: typeof server) =>
    (
      await call(
        buildAuthHeader(key.json().token),
        'GET',
        `/agent/v1/administration/workspaces/${workspace.id}/keys`
      )
    ).statusCode;
  expect([await use(server), await use(own)]).toEqual([200, 200]);
  const count = async () =>
    (await list(asAda)).find(({ id }) => id === ben.id)?.managementKeys;
  expect(await count()).toBe(1);

  await remove(asAda, ben.id);
  expect(await use(server)).toBe(403);
  // What they may do in their own Workspace is another matter.
  expect(await use(own)).toBe(200);
  await appoint(ben.id);
  expect(await use(server)).toBe(403);
  expect(await count()).toBe(0);
});

it('changes nothing on a server without operators', async () => {
  await database.deleteFrom('server_operators').execute();
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);

  // People still register, are in at once and make Workspaces.
  const registered = await call({}, 'POST', '/client/v1/auth/email/register', {
    name: 'Newcomer',
    email: 'newcomer@example.com',
    password: 'ValidPass123!',
  });
  expect(registered.json()).toMatchObject({ type: 'success' });
  const newcomer = buildAuthHeader(registered.json().token);
  const created = await call(newcomer, 'POST', '/client/v1/workspaces', {
    name: 'Trial',
  });
  expect(created.statusCode).toBe(200);

  // Nobody is offered the menus, and nobody can appoint themselves.
  for (const headers of [newcomer, asAda]) {
    const capability = await call(
      headers,
      'GET',
      `/client/v1/accounts/agent-management-keys/capabilities/${created.json().id}`
    );
    expect(capability.json()).toMatchObject({ server: false });
    expect((await call(headers, 'GET', base)).statusCode).toBe(403);
    expect((await open(headers)).statusCode).toBe(403);
  }
  expect((await add(newcomer, registered.json().account.id)).statusCode).toBe(
    403
  );
  expect(await readServerOperatorIds()).toEqual([]);
  expect(
    await database.selectFrom('server_operator_visits').selectAll().execute()
  ).toEqual([]);

  // Suspending from the command line works without an operator, too.
  expect(
    await suspendAccount({ accountId: ben.id, actorId: null })
  ).toMatchObject({ type: 'success' });
});

const waitingChanges = async () => {
  const { rows } = await sql<{ waiting: number }>`
    select count(*)::int as waiting from pg_locks
    where locktype = 'advisory' and not granted
      and classid = 743128 and objid = 94
      and database = (select oid from pg_database
        where datname = current_database())`.execute(database);
  return rows[0]!.waiting;
};

/**
 * Runs the changes at the same time, in the given order: each starts once the
 * one before it waits for the lock, which is given in the order of asking.
 */
const together = async (changes: (() => Promise<unknown>)[]) => {
  const started: Promise<unknown>[] = [];
  await database.transaction().execute(async (tx) => {
    await lockServerOperators(tx);
    for (const change of changes) {
      started.push(change());
      await expect.poll(waitingChanges).toBe(started.length);
    }
  });
  return Promise.all(started);
};

it.each([
  {
    name: 'two operators remove each other',
    changes: () => [
      () => removeServerOperator({ accountId: ben.id, actorId: ada.id }),
      () => removeServerOperator({ accountId: ada.id, actorId: ben.id }),
    ],
    results: ['removed', 'denied'],
  },
  {
    name: 'both step down',
    changes: () => [
      () => removeServerOperator({ accountId: ada.id, actorId: ada.id }),
      () => removeServerOperator({ accountId: ben.id, actorId: ben.id }),
    ],
    results: ['removed', 'last-operator'],
  },
  {
    name: 'one steps down while the other is suspended',
    changes: () => [
      () => removeServerOperator({ accountId: ada.id, actorId: ada.id }),
      () => suspendAccount({ accountId: ben.id, actorId: null }),
    ],
    results: ['removed', { type: 'last-operator' }],
  },
  {
    name: 'one is suspended while the other steps down',
    changes: () => [
      () => suspendAccount({ accountId: ben.id, actorId: null }),
      () => removeServerOperator({ accountId: ada.id, actorId: ada.id }),
    ],
    results: [expect.objectContaining({ type: 'success' }), 'last-operator'],
  },
])('keeps one operator when $name', async ({ changes, results }) => {
  await appoint(ben.id);
  expect(await together(changes())).toEqual(results);
  expect(await activeOperators()).toHaveLength(1);
});

it('refuses somebody who was removed while they were adding another', async () => {
  await appoint(ben.id);
  const target = await createAccount();
  expect(
    await together([
      () => removeServerOperator({ accountId: ben.id, actorId: ada.id }),
      () => appoint(target.id, ben.id),
    ])
  ).toEqual(['removed', 'denied']);
  expect(await readServerOperatorIds()).toEqual([ada.id]);
});

it('keeps somebody who was added just before the one who added them was removed', async () => {
  await appoint(ben.id);
  const target = await createAccount();
  expect(
    await together([
      () => appoint(target.id, ben.id),
      () => removeServerOperator({ accountId: ben.id, actorId: ada.id }),
    ])
  ).toEqual(['added', 'removed']);
  expect((await readServerOperatorIds()).sort()).toEqual(
    [ada.id, target.id].sort()
  );
});

it('adds an operator from the command line of the server', async () => {
  expect(await addServerOperatorByEmail(` ${ben.email.toUpperCase()} `)).toBe(
    'added'
  );
  expect(await addServerOperatorByEmail(ben.email)).toBe('already');
  expect(await addServerOperatorByEmail('nobody@example.com')).toBe(
    'not-found'
  );
  const waiting = await createAccount({ status: AccountStatus.Unverified });
  expect(await addServerOperatorByEmail(waiting.email)).toBe('not-active');
  expect((await history()).at(-1)).toMatchObject({
    actor_type: 'server',
    actor_source: 'server-operators',
    action: 'added',
    subject_id: ben.id,
  });
  expect((await list(asBen)).find(({ id }) => id === ben.id)?.addedBy).toBe(
    null
  );
});
