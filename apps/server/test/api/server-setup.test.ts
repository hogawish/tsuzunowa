// An empty server is what this is about. Use a database of its own.
await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const url = new URL(process.env.POSTGRES_URL!);
  if (url.pathname !== '/colanode_test')
    throw new Error('Expected test database');
  const name = 'server_setup_' + process.pid;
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

vi.mock('ky', () => ({
  default: {
    post: () => ({ json: async () => ({ access_token: 'token' }) }),
    get: () => ({
      json: async () => ({
        id: 'google-1',
        name: 'Google',
        email: 'google@example.com',
        verified_email: true,
      }),
    }),
  },
}));

import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { AccountStatus, ApiErrorCode } from '@colanode/core';
import { database, migrate } from '@colanode/server/data/database';
import { createServerSetup } from '@colanode/server/data/migrations/00091-create-server-setup';
import { recordServerOperators } from '@colanode/server/lib/access-monitor/retention';
import { suspendAccount } from '@colanode/server/lib/account-suspension';
import { config } from '@colanode/server/lib/config';
import {
  canCreateWorkspace,
  canManageWorkspaceCreation,
} from '@colanode/server/lib/creation-policy';
import { readServerOperatorIds } from '@colanode/server/lib/server-operators';
import {
  announceSetup,
  describeSetupLink,
  prepareSetup,
  renewSetupToken,
} from '@colanode/server/lib/server-setup';
import { isAwaitingSetup } from '@colanode/server/lib/server-setup-state';
import { readWebAddress } from '@colanode/server/lib/web-address';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import { createAccount, createDevice } from '../helpers/seed';

const app = buildTestApp();
const original = {
  administration: { ...config.administration },
  account: { ...config.account },
  email: config.email,
  creation: config.workspace.creation,
};
let address = 0;

beforeAll(async () => {
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  await migrate();
});
afterEach(async () => {
  Object.assign(config.administration, original.administration, {
    setupLink: original.administration.setupLink,
  });
  Object.assign(config.account, original.account);
  config.email = original.email;
  config.workspace.creation = original.creation;
  vi.restoreAllMocks();
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  await sql`TRUNCATE accounts, users, workspaces, devices, server_operators
    CASCADE`.execute(database);
  await sql`UPDATE server_setup
    SET state = 'new', token_hash = NULL, completed_at = NULL`.execute(
    database
  );
});
afterAll(() => app.close());

const post = (path: string, payload: object, token?: string) =>
  app.inject({
    method: 'POST',
    url: `/client/v1/${path}`,
    // Everyone has an address of their own, so that no limit is reached.
    headers: {
      'x-forwarded-for': `10.91.${address >> 8}.${address++ & 255}`,
      ...(token && { authorization: `Bearer ${token}` }),
    },
    payload,
  });
const person = (name: string) => ({
  name,
  email: `${name.toLowerCase()}@example.com`,
  password: 'ValidPass123!',
});
const setUp = (token: string, name = 'Operator') =>
  post('auth/setup', { ...person(name), token });
const readConfig = async () =>
  (await app.inject({ method: 'GET', url: '/config' })).json();
const readSetup = () =>
  database.selectFrom('server_setup').selectAll().executeTakeFirstOrThrow();
/** What the access history says about operators, oldest first. */
const readOperatorHistory = () =>
  database
    .selectFrom('access_history')
    .select(['actor_type', 'actor_source', 'action', 'subject_id'])
    .where('kind', '=', 'server_operator')
    .orderBy('sequence')
    .execute();
const begin = async () => {
  config.administration.setupLink = true;
  const setup = await prepareSetup();
  if (setup.state !== 'created') throw new Error(`Setup is ${setup.state}`);
  return setup.token;
};

it('registers the first operator once, with the link alone', async () => {
  const token = await begin();
  expect((await readConfig()).awaitingSetup).toBe(true);
  expect(token.length).toBeGreaterThanOrEqual(43);
  expect(JSON.stringify(await readSetup())).not.toContain(token);

  const wrong = await setUp('x'.repeat(43));
  expect(wrong.statusCode).toBe(400);
  expect(wrong.json().code).toBe(ApiErrorCode.SetupLinkInvalid);

  const response = await setUp(token);
  expect(response.statusCode).toBe(200);
  const login = response.json();
  expect(login).toMatchObject({
    type: 'success',
    account: { email: 'operator@example.com' },
    workspaces: [{ user: { role: 'owner' } }],
  });
  expect((await readOperatorHistory()).at(-1)).toEqual({
    actor_type: 'server',
    actor_source: 'setup-link',
    action: 'added',
    subject_id: login.account.id,
  });

  expect(await readSetup()).toMatchObject({ state: 'done', token_hash: null });
  expect(await readConfig()).not.toHaveProperty('awaitingSetup');
  expect((await setUp(token, 'Again')).json().code).toBe(
    ApiErrorCode.SetupLinkInvalid
  );
  expect(await renewSetupToken()).toBeNull();
  expect(await prepareSetup()).toEqual({ state: 'open' });

  // The new account manages the server, and the next one does not.
  const capability = async (deviceToken: string) =>
    (
      await app.inject({
        method: 'GET',
        url: '/client/v1/accounts/server-administration/usage',
        headers: { authorization: `Bearer ${deviceToken}` },
      })
    ).statusCode;
  const next = await post('auth/email/register', person('Next'));
  expect(next.statusCode).toBe(200);
  expect(await capability(login.token)).toBe(200);
  expect(await capability(next.json().token)).toBe(403);
});

it('lets one of many people with the link through', async () => {
  const token = await begin();
  const responses = await Promise.all(
    Array.from({ length: 6 }, (_, index) => setUp(token, `Person${index}`))
  );
  expect(responses.map((response) => response.statusCode).sort()).toEqual([
    200, 400, 400, 400, 400, 400,
  ]);
  for (const table of ['accounts', 'server_operators'] as const)
    expect(await database.selectFrom(table).selectAll().execute()).toHaveLength(
      1
    );
});

it('gives the link to one of several servers that start together', async () => {
  config.administration.setupLink = true;
  const started = await Promise.all(Array.from({ length: 6 }, prepareSetup));
  expect(started.filter(({ state }) => state === 'created')).toHaveLength(1);
  expect(started.filter(({ state }) => state === 'waiting')).toHaveLength(5);
});

it('replaces the link', async () => {
  const old = await begin();
  const renewed = await renewSetupToken();
  expect(renewed).not.toBe(old);
  expect((await setUp(old)).statusCode).toBe(400);
  expect((await setUp(renewed!)).statusCode).toBe(200);
});

it('refuses every other way in until the operator has registered', async () => {
  const token = await begin();
  config.account.google = {
    enabled: true,
    clientId: 'client',
    clientSecret: 'secret',
  };
  const refused = {
    'auth/email/register': person('Early'),
    'auth/email/login': { email: 'early@example.com', password: 'x' },
    'auth/email/verify': { id: 'x', otp: '123456' },
    'auth/email/password-reset/init': { email: 'early@example.com' },
    'auth/google/login': { code: 'code' },
  };
  for (const [path, payload] of Object.entries(refused)) {
    const response = await post(path, payload);
    expect([path, response.statusCode, response.json().code]).toEqual([
      path,
      400,
      ApiErrorCode.ServerAwaitingSetup,
    ]);
  }
  expect(await database.selectFrom('accounts').selectAll().execute()).toEqual(
    []
  );
  await setUp(token);
  expect((await post('auth/google/login', { code: 'code' })).statusCode).toBe(
    200
  );
});

it.each(['manual', 'email', 'automatic'] as const)(
  'signs the operator in at once with %s verification',
  async (mode) => {
    config.account.verificationType = mode;
    const response = await setUp(await begin());
    expect(response.json()).toMatchObject({ type: 'success' });
    expect(
      await database.selectFrom('accounts').select('status').execute()
    ).toEqual([{ status: AccountStatus.Active }]);
  }
);

it('changes nothing on a server that has an account', async () => {
  const account = await createAccount({
    email: 'member@example.com',
    password: 'ValidPass123!',
  });
  config.administration.setupLink = true;
  expect(await prepareSetup()).toEqual({ state: 'open' });
  expect(await renewSetupToken()).toBeNull();
  expect(await readConfig()).not.toHaveProperty('awaitingSetup');
  const login = await post('auth/email/login', {
    email: account.email,
    password: 'ValidPass123!',
  });
  expect(login.statusCode).toBe(200);
  expect((await post('auth/email/register', person('New'))).statusCode).toBe(
    200
  );
});

it('is open again when accounts arrive while it waits', async () => {
  const token = await begin();
  // As after restoring a backup, or registering while the link was off.
  await createAccount({ email: 'restored@example.com' });
  expect(await isAwaitingSetup()).toBe(false);
  expect((await setUp(token)).json().code).toBe(ApiErrorCode.SetupLinkInvalid);
});

it('marks a server in use as done when it is updated', async () => {
  const again = async () => {
    await createServerSetup.down!(database);
    await createServerSetup.up(database);
    return (await readSetup()).state;
  };
  expect(await again()).toBe('new');
  await createAccount();
  expect(await again()).toBe('done');
});

it('leaves a server without settings as open as before', async () => {
  delete config.administration.setupLink;
  vi.stubEnv('TSUZUNOWA_SETUP_LINK', undefined);
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  await announceSetup();
  expect(write).not.toHaveBeenCalled();
  expect(await readConfig()).not.toHaveProperty('awaitingSetup');

  const registered = await post('auth/email/register', person('Anyone'));
  expect(registered.statusCode).toBe(200);
  const { token } = registered.json();
  const created = await post('workspaces', { name: 'Trial' }, token);
  expect(created.statusCode).toBe(200);
  expect(created.json()).toMatchObject({ name: 'Trial' });
  expect((await post('auth/email/register', person('Next'))).statusCode).toBe(
    200
  );
  // Nobody becomes an operator on the way.
  expect(await readServerOperatorIds()).toEqual([]);
  expect((await readSetup()).state).toBe('new');
  vi.unstubAllEnvs();
});

it('stays out of the way when it is turned off', async () => {
  config.administration.setupLink = false;
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  await announceSetup();
  expect(write).not.toHaveBeenCalled();
  expect((await readSetup()).state).toBe('new');
  expect((await setUp('x'.repeat(43))).statusCode).toBe(400);
  expect((await post('auth/email/register', person('Anyone'))).statusCode).toBe(
    200
  );
});

it('follows the environment when the configuration is silent', async () => {
  delete config.administration.setupLink;
  vi.stubEnv('TSUZUNOWA_SETUP_LINK', 'true');
  expect((await prepareSetup()).state).toBe('created');
  expect(await isAwaitingSetup()).toBe(true);
  vi.stubEnv('TSUZUNOWA_SETUP_LINK', 'false');
  expect(await isAwaitingSetup()).toBe(false);
  vi.unstubAllEnvs();
});

it('writes the link on the first start and how to replace it later', async () => {
  config.administration.setupLink = true;
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  await announceSetup();
  await announceSetup();
  const [first, second] = write.mock.calls.map(([text]) => String(text));
  expect(first).toMatch(/\/setup#token=[\w-]{43}\n/);
  expect(second).not.toContain('#token=');
  expect(second).toContain('setup-link.js');
});

it('treats a stored operator like one in the configuration', async () => {
  config.workspace.creation = 'managed';
  const response = await setUp(await begin());
  const operator = response.json().account.id as string;
  // Without a grant, the operator still received a workspace.
  expect(response.json().workspaces).toHaveLength(1);
  expect(await canCreateWorkspace(operator)).toBe(true);
  expect(await canManageWorkspaceCreation(operator)).toBe(true);

  // The last operator cannot be suspended, however they became one.
  const actor = await createAccount();
  expect(await suspendAccount({ accountId: operator, actorId: null })).toEqual({
    type: 'last-operator',
  });
  config.administration.operatorAccountIds = [actor.id];
  expect(
    await suspendAccount({
      accountId: operator,
      actorId: actor.id,
      confirmOnlyOwner: true,
    })
  ).toMatchObject({ type: 'success' });
  // Suspended, they manage nothing. The configuration is the way back in.
  expect(await canManageWorkspaceCreation(operator)).toBe(false);
  const device = await createDevice({ accountId: actor.id });
  const list = await post(
    'accounts/server-administration/accounts/search',
    {},
    device.token
  );
  expect(list.statusCode).toBe(200);
  expect(
    list.json().items.map((item: { isOperator: boolean }) => item.isOperator)
  ).toEqual([true, true]);
});

it('does not report a stored operator as removed from the configuration', async () => {
  const operator = (await setUp(await begin())).json().account.id as string;
  const listed = (await createAccount()).id;
  await recordServerOperators([]);
  const before = await readOperatorHistory();
  await recordServerOperators([operator, listed]);
  await recordServerOperators([]);
  expect((await readOperatorHistory()).slice(before.length)).toEqual(
    ['added', 'removed'].map((action) => ({
      actor_type: 'server',
      actor_source: 'configuration',
      action,
      subject_id: listed,
    }))
  );
});

it.each([
  [undefined, {}, 'http://localhost:4000'],
  [{ protocol: 'https', domain: 'a.example.com' }, {}, 'https://a.example.com'],
  [undefined, { HTTP: '80' }, 'http://localhost:80'],
  [undefined, { SITE: 'http://', HTTP: '4100' }, 'http://localhost:4100'],
  [undefined, { SITE: 'a.example.com', HTTPS: '443' }, 'https://a.example.com'],
  [
    undefined,
    { SITE: 'a.example.com, b.example.com', HTTPS: '4443' },
    'https://a.example.com:4443',
  ],
  [
    undefined,
    { SITE: 'http://a.example.com', HTTP: '80' },
    'http://a.example.com',
  ],
  [
    undefined,
    { SITE: 'https://a.example.com:9443', HTTPS: '443' },
    'https://a.example.com:9443',
  ],
])('writes the address people open (%j, %j)', (web, env, expected) => {
  const { SITE, HTTP, HTTPS } = env as Record<string, string | undefined>;
  expect(
    readWebAddress(web, {
      TSUZUNOWA_SITE_ADDRESS: SITE,
      TSUZUNOWA_HTTP_PORT: HTTP,
      TSUZUNOWA_HTTPS_PORT: HTTPS,
    } as unknown as NodeJS.ProcessEnv)
  ).toBe(expected);
});

it('does not repeat the secret in answers', async () => {
  const token = await begin();
  expect(describeSetupLink(token)).toContain(token);
  const responses = [
    await post('auth/setup', { ...person('Bad'), email: 'no', token }),
    await setUp(token),
    await setUp(token),
  ];
  for (const response of responses) expect(response.body).not.toContain(token);
});
