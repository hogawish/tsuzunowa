// The setting is global to a database. Use a separate one, so that turning it
// on cannot shut out the tests that run beside these.
await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const url = new URL(process.env.POSTGRES_URL!);
  if (url.pathname !== '/colanode_test')
    throw new Error('Expected test database');
  const name = 'ip_restriction_' + process.pid;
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

const google = vi.hoisted(() => ({ id: 'google-1' }));
vi.mock('ky', () => ({
  default: {
    post: () => ({ json: async () => ({ access_token: 'token' }) }),
    get: () => ({ json: async () => ({ id: google.id }) }),
  },
}));

import type { AddressInfo } from 'node:net';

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
import { WebSocket } from 'ws';

import {
  ApiErrorCode,
  IP_NOT_ALLOWED_SOCKET_CODE,
  type IpRestrictionPreview,
  type IpRestrictionResult,
  type IpRestrictionSettings,
} from '@colanode/core';
import { database, migrate } from '@colanode/server/data/database';
import { newAgentCredential } from '@colanode/server/lib/agent-keys';
import { config } from '@colanode/server/lib/config';
import { trustedProxiesConfigSchema } from '@colanode/server/lib/config/trusted-proxies';
import * as settings from '@colanode/server/lib/ip-restriction/settings';
import {
  ipRestriction,
  IpRestrictionService,
} from '@colanode/server/services/ip-restriction-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createWorkspace,
} from '../helpers/seed';

const base = '/client/v1/accounts/server-administration/ip-restriction/';
const PROXY = '192.0.2.10';
const INSIDE = '198.51.100.5';
const OUTSIDE = '203.0.113.9';
const office = { name: 'Office', cidr: '198.51.100.0/24' };
const password = 'password123';

const original = {
  proxies: config.trustedProxies,
  administration: { ...config.administration },
  google: config.account.google,
  limits: { ...config.rateLimits },
};

type App = ReturnType<typeof buildTestApp>;
let app: App;
let routes: { method: string; url: string }[];
let headers: Record<string, string>;
let operatorId: string;

const openApp = () => {
  const next = buildTestApp();
  routes = [];
  next.addHook('onRoute', ({ method, url }) => {
    for (const item of [method].flat()) routes.push({ method: item, url });
  });
  return next;
};

const from = (ip: string) => ({
  remoteAddress: PROXY,
  headers: { ...headers, 'x-forwarded-for': ip },
});
const read = async (ip = INSIDE) =>
  (await app.inject({ url: base, ...from(ip) })).json<IpRestrictionSettings>();
const put = (
  payload: Record<string, unknown>,
  ip = INSIDE,
  auth = { currentPassword: password } as Record<string, unknown>
) =>
  app.inject({
    method: 'PUT',
    url: base,
    ...from(ip),
    payload: { ...auth, ...payload },
  });
const save = async (enabled: boolean, ranges = [office], ip = INSIDE) => {
  const { version } = await read(ip);
  return put({ enabled, ranges, expectedVersion: version }, ip);
};
const finish = (action: 'confirm' | 'undo', expectedVersion: number) =>
  app.inject({
    method: 'POST',
    url: base + action,
    ...from(INSIDE),
    payload: { expectedVersion },
  });
const turnOn = async (ranges = [office]) => {
  const response = await save(true, ranges);
  expect(response.statusCode).toBe(200);
  const { version } = response.json<IpRestrictionResult>();
  expect((await finish('confirm', version)).statusCode).toBe(200);
};
const statusFrom = async (ip: string, target = app) =>
  (await target.inject({ url: '/config', ...from(ip) })).statusCode;
const passDeadline = () =>
  sql`update ip_restriction_settings
    set confirm_by = clock_timestamp() - interval '1 second'`.execute(database);

beforeAll(async () => {
  await migrate();
  const operator = await createAccount();
  operatorId = operator.id;
  headers = buildAuthHeader(
    (await createDevice({ accountId: operator.id })).token
  );
});

beforeEach(async () => {
  config.trustedProxies = [PROXY];
  config.administration.operatorAccountIds = [operatorId];
  config.administration.ipRestriction = undefined;
  config.rateLimits.authEmail = { limit: 1000, window: 60 };
  config.rateLimits.deviceApi = { limit: 10_000, window: 60 };
  await database.deleteFrom('ip_restriction_settings_audit').execute();
  await database
    .updateTable('ip_restriction_settings')
    .set({
      version: 0,
      enabled: false,
      ranges: '[]',
      previous: null,
      confirm_by: null,
      suspended: false,
    })
    .execute();
  app = openApp();
  await app.ready();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

afterAll(() => {
  config.trustedProxies = original.proxies;
  config.administration = original.administration;
  config.account.google = original.google;
  config.rateLimits = original.limits;
});

it('lets everyone in while it is off, as before', async () => {
  expect(await read(OUTSIDE)).toMatchObject({
    enabled: false,
    ranges: [],
    version: 0,
    confirmBy: null,
    address: OUTSIDE,
    obstacle: null,
    history: [],
    verification: { password: true, google: false },
  });
  // Ranges can be prepared without your own address while it is off.
  expect((await save(false, [office], OUTSIDE)).json()).toEqual({
    version: 1,
    confirmBy: null,
  });
  expect(await statusFrom(OUTSIDE)).toBe(200);
});

it('is for server operators only', async () => {
  config.administration.operatorAccountIds = [];
  const answers = await Promise.all([
    app.inject({ url: base, ...from(INSIDE) }),
    app.inject({
      method: 'POST',
      url: base + 'preview',
      ...from(INSIDE),
      payload: { ranges: [] },
    }),
    put({ enabled: false, ranges: [], expectedVersion: 0 }),
    finish('confirm', 0),
    finish('undo', 0),
  ]);
  expect(answers.map((answer) => answer.statusCode)).toEqual(
    Array(5).fill(403)
  );
});

it.each([
  { name: 'no proxy', proxies: [], through: [] },
  { name: 'one proxy', proxies: [PROXY], through: [PROXY] },
  {
    name: 'two proxies',
    proxies: [PROXY, '2001:db8:ffff::1'],
    through: ['2001:db8:ffff::1', PROXY],
  },
])('decides by the real address with $name', async ({ proxies, through }) => {
  await turnOn([office, { name: 'IPv6', cidr: '2001:db8:1::/48' }]);
  await app.close();
  config.trustedProxies = proxies;
  app = openApp();
  // `through` lists the proxies from the visitor to the server.
  const status = async (ip: string, claimed: Record<string, string> = {}) => {
    const path = [ip, ...through];
    const remoteAddress = path.pop()!;
    const known = claimed['x-forwarded-for'];
    const forwarded = [...(known ? [known] : []), ...path].join(', ');
    const response = await app.inject({
      url: '/config',
      remoteAddress,
      headers: {
        ...claimed,
        ...(forwarded && { 'x-forwarded-for': forwarded }),
      },
    });
    return response.statusCode;
  };
  for (const ip of [INSIDE, `::ffff:${INSIDE}`, '2001:db8:1::5'])
    expect(await status(ip), ip).toBe(200);
  for (const ip of [OUTSIDE, `::ffff:${OUTSIDE}`, '2001:db8:2::5']) {
    expect(await status(ip), ip).toBe(403);
    // Naming an allowed address does not help.
    for (const header of [
      'x-forwarded-for',
      'cf-connecting-ip',
      'x-real-ip',
      'forwarded',
    ])
      expect(
        await status(ip, {
          [header]: header === 'forwarded' ? `for=${INSIDE}` : INSIDE,
        }),
        `${ip} with ${header}`
      ).toBe(403);
  }
});

it('refuses every registered route from outside', async () => {
  await turnOn();
  expect(routes.length).toBeGreaterThan(200);
  for (const { method, url } of routes) {
    // The browser asks this before a request. The answer carries no data.
    if (method === 'OPTIONS') continue;
    const response = await app.inject({
      method: method as 'GET',
      url: url.replace(/:[A-Za-z]+/g, 'x').replace('*', 'x'),
      ...from(OUTSIDE),
    });
    expect(response.statusCode, `${method} ${url}`).toBe(403);
    if (method !== 'HEAD')
      expect(response.json(), `${method} ${url}`).toEqual({
        code: ApiErrorCode.IpNotAllowed,
        message: expect.stringContaining(OUTSIDE),
        ip: OUTSIDE,
      });
  }
  const unknown = await app.inject({ url: '/no/such/path', ...from(OUTSIDE) });
  expect(unknown.statusCode).toBe(403);
  expect(unknown.body).not.toContain(office.cidr);
  expect(unknown.body).not.toContain(office.name);
});

it('lets another origin read why it was refused', async () => {
  await turnOn();
  const request = from(OUTSIDE);
  const response = await app.inject({
    url: '/config',
    ...request,
    headers: { ...request.headers, origin: 'http://localhost:4000' },
  });
  expect(response.statusCode).toBe(403);
  expect(response.headers['access-control-allow-origin']).toBeTruthy();
});

it('answers only the health check from inside the container', async () => {
  await turnOn();
  const ask = (url: string, extra: Record<string, string> = {}) =>
    app
      .inject({ url, remoteAddress: '127.0.0.1', headers: extra })
      .then((response) => response.statusCode);
  expect(await ask('/config')).toBe(200);
  expect(await ask('/config', { 'x-forwarded-for': '127.0.0.1' })).toBe(403);
  expect(await ask('/')).toBe(403);
  expect(await ask('/config/')).toBe(403);
  expect(await ask(base)).toBe(403);
});

it('refuses what would shut the operator out', async () => {
  const messageOf = async (
    ranges: { name: string; cidr: string }[],
    enabled = true
  ) => {
    const response = await save(enabled, ranges);
    expect(response.statusCode).toBe(400);
    return response.json<{ message: string }>().message;
  };
  expect(await messageOf([])).toContain(INSIDE);
  expect(await messageOf([{ name: '', cidr: '203.0.113.0/24' }])).toContain(
    'shut yourself out'
  );
  expect(await messageOf([{ name: '', cidr: '0.0.0.0/0' }])).toContain('range');
  expect(await messageOf([office, { name: '', cidr: 'office' }])).toContain(
    'office'
  );
  expect(await messageOf([office, office])).toContain('twice');
  expect(
    await messageOf([office, { name: '', cidr: '192.0.2.0/24' }], false)
  ).toContain('reverse proxy');
  expect((await read()).version).toBe(0);
});

it('stays off when the address cannot be relied on', async () => {
  const attempt = async (
    proxies: string[] | undefined,
    remoteAddress: string,
    forwarded?: string
  ) => {
    await app.close();
    config.trustedProxies = proxies;
    app = openApp();
    const extra = forwarded ? { 'x-forwarded-for': forwarded } : {};
    const request = { remoteAddress, headers: { ...headers, ...extra } };
    const current = await app.inject({ url: base, ...request });
    const response = await app.inject({
      method: 'PUT',
      url: base,
      ...request,
      payload: {
        enabled: true,
        ranges: [office],
        expectedVersion: 0,
        currentPassword: password,
      },
    });
    expect(response.statusCode).toBe(400);
    return current.json<IpRestrictionSettings>().obstacle;
  };
  expect(await attempt(undefined, INSIDE)).toEqual({
    code: 'proxies-not-configured',
    address: null,
  });
  expect(await attempt([], INSIDE, OUTSIDE)).toEqual({
    code: 'unlisted-proxy',
    address: INSIDE,
  });
  expect(await attempt([PROXY], PROXY)).toEqual({
    code: 'hidden-address',
    address: PROXY,
  });
  expect(await attempt([PROXY], PROXY, 'unknown')).toMatchObject({
    code: expect.stringMatching(/unreadable|hidden/),
  });
});

it('refuses everyone when trustedProxies is removed while it is on', async () => {
  await turnOn();
  config.trustedProxies = undefined;
  expect(await statusFrom(INSIDE)).toBe(403);
  config.administration.ipRestriction = 'off';
  expect(await statusFrom(OUTSIDE)).toBe(200);
});

it('asks who you are before it saves', async () => {
  const attempt = async (auth: Record<string, unknown>) => {
    const response = await put(
      { enabled: true, ranges: [office], expectedVersion: 0 },
      INSIDE,
      auth
    );
    return [response.statusCode, response.json<{ code?: string }>().code];
  };
  expect(await attempt({})).toEqual([400, ApiErrorCode.BadRequest]);
  expect(await attempt({ currentPassword: 'wrong' })).toEqual([
    400,
    ApiErrorCode.CurrentPasswordIncorrect,
  ]);
  // This account never signed in with Google.
  expect(await attempt({ googleCode: 'code' })).toEqual([
    400,
    ApiErrorCode.BadRequest,
  ]);
  config.rateLimits.authEmail = { limit: 1, window: 60 };
  expect(await attempt({ currentPassword: password })).toEqual([
    429,
    ApiErrorCode.TooManyRequests,
  ]);
  expect((await read()).version).toBe(0);
});

it('accepts a new Google sign-in from an account without a password', async () => {
  config.account.google = {
    enabled: true,
    clientId: 'client',
    clientSecret: 'secret',
  };
  const account = await createAccount();
  await database
    .updateTable('accounts')
    .set({
      password: null,
      attributes: JSON.stringify({ googleId: 'google-1' }),
    })
    .where('id', '=', account.id)
    .execute();
  config.administration.operatorAccountIds = [account.id];
  const operatorHeaders = headers;
  headers = buildAuthHeader(
    (await createDevice({ accountId: account.id })).token
  );
  try {
    expect((await read()).verification).toEqual({
      password: false,
      google: true,
    });
    const change = { enabled: true, ranges: [office], expectedVersion: 0 };
    google.id = 'google-2';
    expect(
      (await put(change, INSIDE, { googleCode: 'code' })).json()
    ).toMatchObject({ code: ApiErrorCode.GoogleAuthFailed });
    google.id = 'google-1';
    expect((await put(change, INSIDE, { googleCode: 'code' })).statusCode).toBe(
      200
    );
  } finally {
    headers = operatorHeaders;
    config.account.google = original.google;
  }
});

it('applies at once and keeps a change only when it is confirmed', async () => {
  const on = (await save(true)).json<IpRestrictionResult>();
  const left = new Date(on.confirmBy!).getTime() - Date.now();
  expect(left).toBeGreaterThan(9 * 60_000);
  expect(left).toBeLessThan(11 * 60_000);
  expect(await statusFrom(OUTSIDE)).toBe(403);

  // Nothing else can be changed until this one is decided.
  expect((await save(true, [office])).statusCode).toBe(409);
  expect((await finish('confirm', on.version - 1)).statusCode).toBe(409);
  expect((await finish('confirm', on.version)).statusCode).toBe(200);
  expect(await read()).toMatchObject({ enabled: true, confirmBy: null });

  // Adding a range or renaming one shuts nobody out.
  const home = { name: 'Home', cidr: '203.0.113.0/24' };
  expect((await save(true, [office, home])).json()).toMatchObject({
    confirmBy: null,
  });
  expect(await statusFrom(OUTSIDE)).toBe(200);
  expect(
    (await save(true, [{ ...office, name: 'HQ' }, home])).json()
  ).toMatchObject({ confirmBy: null });

  // Taking one away does. Undoing does not have to wait.
  const less = (await save(true)).json<IpRestrictionResult>();
  expect(less.confirmBy).not.toBeNull();
  expect(await statusFrom(OUTSIDE)).toBe(403);
  expect((await finish('undo', less.version)).statusCode).toBe(200);
  expect(await statusFrom(OUTSIDE)).toBe(200);

  // A change made from an outdated screen is refused.
  expect(
    (await put({ enabled: false, ranges: [], expectedVersion: 1 })).statusCode
  ).toBe(409);
  expect((await save(false)).json()).toMatchObject({ confirmBy: null });

  const { history } = await read();
  expect(history.map(({ action }) => action)).toEqual([
    'changed',
    'undone',
    'changed',
    'changed',
    'changed',
    'confirmed',
    'changed',
  ]);
  expect(history.at(-1)).toMatchObject({
    actorId: operatorId,
    previous: { enabled: false, ranges: [] },
    next: { enabled: true, ranges: [office] },
  });
});

it('puts the previous setting back when nobody confirms', async () => {
  const { version } = (await save(true)).json<IpRestrictionResult>();
  expect(await statusFrom(OUTSIDE)).toBe(403);
  await passDeadline();
  expect((await finish('confirm', version)).statusCode).toBe(409);
  await ipRestriction.reload();
  expect(await statusFrom(OUTSIDE)).toBe(200);
  expect(await read()).toMatchObject({
    enabled: false,
    confirmBy: null,
    history: [{ action: 'expired', actorId: null }, { action: 'changed' }],
  });
});

it('puts it back when the server restarts in between', async () => {
  await save(true);
  await app.close();
  await passDeadline();
  // A new process has nothing in memory yet.
  const restarted = new IpRestrictionService();
  await restarted.start();
  expect(restarted.check(OUTSIDE)).toBe('allowed');
  restarted.stop();
  app = openApp();
  expect(await statusFrom(OUTSIDE)).toBe(200);
  expect((await read()).history[0]).toMatchObject({ action: 'expired' });
});

it('ends the trial on time without reading the database again', async () => {
  await save(true);
  expect(ipRestriction.check(OUTSIDE)).toBe('refused');
  vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 10 * 60_000);
  expect(ipRestriction.check(OUTSIDE)).toBe('allowed');
});

it('refuses when it cannot read the setting, and recovers', async () => {
  expect(new IpRestrictionService().check(INSIDE)).toBe('unknown');
  await turnOn();
  const now = performance.now();
  const clock = vi.spyOn(performance, 'now');
  vi.spyOn(settings, 'readIpRestriction').mockRejectedValue(new Error('down'));
  clock.mockReturnValue(now + 20_000);
  await ipRestriction.reload();
  expect(await statusFrom(INSIDE)).toBe(200);
  clock.mockReturnValue(now + 40_000);
  await ipRestriction.reload();
  expect(await statusFrom(INSIDE)).toBe(503);
  vi.restoreAllMocks();
  await ipRestriction.reload();
  expect(await statusFrom(INSIDE)).toBe(200);
});

it('can be turned off in the configuration file', async () => {
  await turnOn();
  await app.close();
  config.administration.ipRestriction = 'off';
  app = openApp();
  expect(await statusFrom(OUTSIDE)).toBe(200);
  expect(await read(OUTSIDE)).toMatchObject({
    enabled: true,
    suspended: true,
    history: [{ action: 'suspended', actorId: null }, {}, {}],
  });
  await app.close();
  config.administration.ipRestriction = undefined;
  app = openApp();
  expect(await statusFrom(OUTSIDE)).toBe(403);
  expect((await read()).history[0]).toMatchObject({ action: 'resumed' });
});

it('ends open connections that are now outside', async () => {
  await app.close();
  config.trustedProxies = ['127.0.0.1'];
  app = openApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const connect = async (ip: string) => {
    const device = await createDevice({ accountId: operatorId });
    const forwarded = { 'x-forwarded-for': ip };
    const ticket = await fetch(`http://127.0.0.1:${port}/client/v1/sockets`, {
      method: 'POST',
      headers: { ...buildAuthHeader(device.token), ...forwarded },
    });
    const { id } = (await ticket.json()) as { id: string };
    const url = `ws://127.0.0.1:${port}/client/v1/sockets/${id}`;
    const socket = new WebSocket(url, { headers: forwarded });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return socket;
  };
  const inside = await connect(INSIDE);
  const outside = await connect(OUTSIDE);
  await vi.waitFor(async () => {
    const { socketService } =
      await import('@colanode/server/services/socket-service');
    expect(socketService.count().connections).toBe(2);
  });
  const closed = new Promise<number>((resolve) =>
    outside.once('close', resolve)
  );

  const started = Date.now();
  const response = await fetch(`http://127.0.0.1:${port}${base}`, {
    method: 'PUT',
    headers: {
      ...headers,
      'content-type': 'application/json',
      'x-forwarded-for': INSIDE,
    },
    body: JSON.stringify({
      enabled: true,
      ranges: [office],
      expectedVersion: 0,
      currentPassword: password,
    }),
  });
  expect(response.status).toBe(200);
  expect(await closed).toBe(IP_NOT_ALLOWED_SOCKET_CODE);
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(inside.readyState).toBe(WebSocket.OPEN);

  // The upgrade itself is refused too, also with a ticket from inside.
  const ticket = await fetch(`http://127.0.0.1:${port}/client/v1/sockets`, {
    method: 'POST',
    headers: { ...headers, 'x-forwarded-for': INSIDE },
  });
  const { id } = (await ticket.json()) as { id: string };
  const late = new WebSocket(`ws://127.0.0.1:${port}/client/v1/sockets/${id}`, {
    headers: { 'x-forwarded-for': OUTSIDE },
  });
  const status = await new Promise((resolve) => {
    late.once('unexpected-response', (_request, answer) =>
      resolve(answer.statusCode)
    );
    late.once('open', () => resolve('open'));
    late.on('error', () => {});
  });
  expect(status).toBe(403);
  inside.close();
});

it('shows who and what would stop working', async () => {
  const person = await createAccount({ name: 'Away' });
  const { device } = await createDevice({ accountId: person.id });
  await database
    .updateTable('devices')
    .set({ ip: OUTSIDE, synced_at: new Date() })
    .where('id', '=', device.id)
    .execute();
  const old = await createDevice({ accountId: person.id });
  await sql`update devices set ip = ${OUTSIDE},
    created_at = now() - interval '40 days',
    synced_at = now() - interval '31 days'
    where id = ${old.device.id}`.execute(database);

  // A key's address is recorded when it is used.
  const workspace = await createWorkspace({ createdBy: person.id });
  const credential = newAgentCredential();
  await database
    .insertInto('agent_keys')
    .values({
      id: credential.id,
      account_id: person.id,
      workspace_id: workspace.id,
      name: 'Importer',
      secret_hash: credential.secretHash,
      claimed_at: new Date(),
      scopes: JSON.stringify({}),
      allow_workspace_creation: true,
      primary_scope_revoked_at: null,
      created_at: new Date(),
      expires_at: new Date(Date.now() + 86_400_000),
      revoked_at: null,
      last_used_at: new Date(),
    })
    .execute();
  const preview = async (ranges = [office]) =>
    (
      await app.inject({
        method: 'POST',
        url: base + 'preview',
        ...from(INSIDE),
        payload: { ranges },
      })
    ).json<IpRestrictionPreview>();
  expect(await preview()).toMatchObject({ blockedKeys: [], unknownKeys: 1 });
  const use = await app.inject({
    url: '/agent/v1/session',
    remoteAddress: PROXY,
    headers: {
      authorization: `Bearer ${credential.token}`,
      'x-forwarded-for': OUTSIDE,
    },
  });
  expect(use.statusCode).toBe(200);

  expect(await preview()).toMatchObject({
    address: INSIDE,
    includesYou: true,
    problem: null,
    unknownKeys: 0,
    blockedKeys: [
      { name: 'Importer', kind: 'agent', owner: 'Away', address: OUTSIDE },
    ],
  });
  const { blockedDevices } = await preview();
  expect(
    blockedDevices.filter(({ accountId }) => accountId === person.id)
  ).toMatchObject([{ name: 'Away', address: OUTSIDE }]);
  expect(
    await preview([office, { name: '', cidr: '203.0.113.0/24' }])
  ).toMatchObject({ blockedKeys: [] });
  expect((await read()).version).toBe(0);
});

it('tells the access history that it changed, without addresses', async () => {
  const read = () =>
    database
      .selectFrom('access_history')
      .select(['actor_type', 'actor_account_id', 'before', 'after'])
      .where('kind', '=', 'ip_restriction')
      .orderBy('sequence', 'desc')
      .execute();
  const before = (await read()).length;
  await turnOn();
  const entries = await read();
  expect(entries).toHaveLength(before + 1);
  expect(entries[0]).toEqual({
    actor_type: 'account',
    actor_account_id: operatorId,
    before: { ipRestriction: false },
    after: { ipRestriction: true, ranges: 'changed' },
  });
  expect(JSON.stringify(entries)).not.toContain('198.51.100');
});

it('counts the servers of a cluster that are behind', async () => {
  const mode = config.mode;
  config.mode = 'cluster';
  const other = new IpRestrictionService();
  try {
    await other.reload();
    await ipRestriction.reload();
    expect((await read()).waitingServers).toBe(0);
    const { version } = (await save(true)).json<IpRestrictionResult>();
    expect(other.check(OUTSIDE)).toBe('allowed');
    expect(await ipRestriction.countWaitingServers(version)).toBe(1);
    await other.reload();
    expect(other.check(OUTSIDE)).toBe('refused');
    expect(await ipRestriction.countWaitingServers(version)).toBe(0);
  } finally {
    config.mode = mode;
  }
});

it('accepts "direct" for a server without a proxy', () => {
  expect(trustedProxiesConfigSchema.parse('direct')).toEqual([]);
  expect(trustedProxiesConfigSchema.safeParse('proxy').success).toBe(false);
});
