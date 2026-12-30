import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

// Usage totals are global to a database. Use a separate one so that parallel
// tests cannot change them.
await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const url = new URL(process.env.POSTGRES_URL!);
  if (url.pathname !== '/colanode_test')
    throw new Error('Expected test database');
  const name = 'server_usage_' + process.pid;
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

import {
  serverMeasurementPointsSchema,
  serverMeasurementsSchema,
  serverMeasures,
  usageOverviewSchema,
  usageSeriesSchema,
} from '@colanode/core';
import { database, migrate } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { updateNode } from '@colanode/server/lib/nodes';
import { saveCapacity, saveTraffic } from '@colanode/server/lib/usage/history';
import {
  rollUpMeasurements,
  saveReadings,
} from '@colanode/server/lib/usage/measurements';

import { buildTestApp } from '../helpers/app';
import { olderUsageOverviewSchema } from '../helpers/older-usage-overview';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const base = '/client/v1/accounts/server-administration/usage/';
const originalOperators = config.administration.operatorAccountIds;
const originalUsage = {
  attachmentLimitGb: undefined,
  databaseLimitGb: undefined,
  ...config.usage,
};

beforeAll(async () => {
  await migrate();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  config.administration.operatorAccountIds = originalOperators;
  Object.assign(config.usage, originalUsage);
  await sql`TRUNCATE usage_capacity, usage_traffic, usage_readings, usage_measurements`.execute(
    database
  );
});
afterAll(() => app.close());

const signIn = async () => {
  const account = await createAccount();
  const device = await createDevice({ accountId: account.id });
  return { account, headers: buildAuthHeader(device.token) };
};
const signInOperator = async () => {
  const operator = await signIn();
  config.administration.operatorAccountIds = [operator.account.id];
  return operator;
};
const sample = (workspaceId: string, spaceId: string, fileBytes: number) => ({
  workspaceId,
  spaceId,
  nodes: '4',
  records: '1',
  nodeBytes: '10',
  documentBytes: '20',
  files: '2',
  fileBytes: String(fileBytes),
  movedFileBytes: '0',
  historyBytes: '30',
});

it('is only for server operators, on every path', async () => {
  const operator = await signInOperator();
  const owner = await signIn();
  const workspace = await createWorkspace({ createdBy: owner.account.id });
  await createUser({
    workspaceId: workspace.id,
    account: owner.account,
    role: 'owner',
  });
  const paths = [
    base,
    base + 'series?range=7d',
    base + 'measurements?range=7d',
    base + 'measurements/points?range=7d&measure=people',
    base +
      'readings.csv?from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z',
  ];
  const status = async (url: string, headers?: Record<string, string>) =>
    (await app.inject({ url, headers })).statusCode;

  for (const url of paths) {
    expect(await status(url)).toBe(401);
    expect(await status(url, (await signIn()).headers)).toBe(403);
    // Owning a Workspace does not open it, not even for that Workspace.
    expect(await status(url, owner.headers)).toBe(403);
    expect(await status(url, operator.headers)).toBe(200);
  }
  expect(
    await status(
      `${base}series?range=7d&workspaceId=${workspace.id}`,
      owner.headers
    )
  ).toBe(403);

  // An Agent key is refused even when the operator issued it.
  const member = await createUser({
    workspaceId: workspace.id,
    account: operator.account,
    role: 'owner',
  });
  const space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
  const issued = await app.inject({
    method: 'POST',
    url: '/client/v1/accounts/agent-keys',
    headers: operator.headers,
    payload: {
      workspaceId: workspace.id,
      name: 'test',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      scopes: { [space]: 'read' },
      allowWorkspaceCreation: false,
      allowSpaceCreation: false,
    },
  });
  expect(issued.statusCode, issued.body).toBe(201);
  for (const url of paths)
    expect(await status(url, buildAuthHeader(issued.json().token))).toBe(401);
});

it('tells off, waiting and recorded apart', async () => {
  const { headers } = await signInOperator();
  const read = async () => {
    const response = await app.inject({ url: base, headers });
    expect(response.headers['cache-control']).toBe('private, no-store');
    return usageOverviewSchema.parse(response.json());
  };
  vi.stubEnv('TSUZUNOWA_USAGE_ENABLED', 'false');
  expect(await read()).toMatchObject({
    enabled: false,
    recordingSince: null,
    current: null,
  });
  vi.stubEnv('TSUZUNOWA_USAGE_ENABLED', 'true');
  expect(await read()).toMatchObject({ enabled: true, recordingSince: null });

  await database
    .transaction()
    .execute((trx) => saveCapacity(trx, [sample('', '', 0)], new Date()));
  const recorded = await read();
  expect(recorded.recordingSince).not.toBeNull();
  expect(recorded.current).toMatchObject({ fileBytes: 0, historyBytes: 30 });
  const { database: files } = recorded.storage;
  expect(files.bytes).toBeGreaterThan(files.indexBytes);
});

it('names a Space only to an operator who may open it', async () => {
  const { account, headers } = await signInOperator();
  const owner = await signIn();
  const workspace = await createWorkspace({ createdBy: owner.account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account: owner.account,
    role: 'owner',
  });
  const place = { workspaceId: workspace.id, userId: user.id };
  const secret = await createSpaceNode({ ...place, name: 'Secret plans' });
  await database
    .transaction()
    .execute((trx) =>
      saveCapacity(
        trx,
        [
          sample('', '', 9),
          sample(workspace.id, '', 9),
          sample(workspace.id, secret, 5),
          sample(workspace.id, 'gone', 2),
        ],
        new Date()
      )
    );
  const read = async (spaceId?: string) => {
    const response = await app.inject({
      url:
        base +
        'series?range=24h&workspaceId=' +
        workspace.id +
        (spaceId ? '&spaceId=' + spaceId : ''),
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    const series = usageSeriesSchema.parse(response.json());
    expect(series.workspace?.name).toBeTruthy();
    return { series, body: response.body };
  };
  const hidden = { id: secret, name: null, hidden: true };
  const deleted = { id: 'gone', name: null, deleted: true };
  const expectHidden = async () => {
    const list = await read();
    expect(list.body).not.toContain('Secret');
    expect(list.series.children).toHaveLength(2);
    expect(list.series.children).toContainEqual({
      ...hidden,
      capacity: expect.objectContaining({ fileBytes: 5 }),
      rxBytes: 0,
      txBytes: 0,
    });
    expect(list.series.children).toContainEqual(
      expect.objectContaining(deleted)
    );
    const single = await read(secret);
    expect(single.body).not.toContain('Secret');
    expect(single.series.space).toEqual(hidden);
    expect(single.series.capacity).toHaveLength(1);
  };

  // Neither running the server nor being in the Workspace opens the Space.
  await expectHidden();
  const member = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  await expectHidden();

  await updateNode({
    nodeId: secret,
    userId: user.id,
    workspaceId: workspace.id,
    updater: (attributes) => {
      if (attributes.type !== 'space') throw new Error('Not a Space');
      attributes.collaborators[member.id] = 'viewer';
      return attributes;
    },
  });
  const named = { id: secret, name: 'Secret plans' };
  expect((await read()).series.children).toContainEqual(
    expect.objectContaining(named)
  );
  expect((await read(secret)).series.space).toEqual(named);

  // Once it is deleted, it is no longer hidden, for anyone.
  await database.deleteFrom('nodes').where('id', '=', secret).execute();
  expect((await read()).series.children).toContainEqual(
    expect.objectContaining({ id: secret, name: null, deleted: true })
  );
  expect((await read(secret)).series.space).toEqual({
    id: secret,
    name: null,
    deleted: true,
  });
});

it('measures what is stored now, without any record', async () => {
  const { headers } = await signInOperator();
  config.usage.databaseLimitGb = 1 / 1024 ** 3;
  const overview = usageOverviewSchema.parse(
    (await app.inject({ url: base, headers })).json()
  );
  expect(overview).toMatchObject({ recordingSince: null, current: null });
  expect(overview.storage.attachments).toEqual({ files: 0, bytes: 0 });
  expect(overview.storage.database.bytes).toBeGreaterThan(0);
  // Only a limit that the operator chose has a share in use.
  expect(overview.chosenLimits).toEqual([
    expect.objectContaining({ id: 'database', level: 'critical' }),
  ]);
  for (const disk of overview.disks)
    expect(Object.keys(disk).toSorted()).toEqual([
      'freeBytes',
      'holds',
      'level',
    ]);
});

it('still answers apps from before the cost estimate was removed', async () => {
  const { headers } = await signInOperator();
  const read = async () =>
    olderUsageOverviewSchema.parse(
      (await app.inject({ url: base, headers })).json()
    );
  expect(await read()).toMatchObject({
    current: null,
    storage: { disk: { totalBytes: expect.any(Number) } },
    limits: [{ id: 'disk', reach: null }],
    plans: [],
  });

  config.usage.attachmentLimitGb = 1000;
  config.usage.databaseLimitGb = 1 / 1024 ** 3;
  await database
    .transaction()
    .execute((trx) => saveCapacity(trx, [sample('', '', 840)], new Date()));
  const overview = await read();
  expect(overview.current).toMatchObject({ files: 2, fileBytes: 840 });
  expect(overview.database.bytes).toBeGreaterThan(0);
  expect(overview.limits).toMatchObject([
    { id: 'disk' },
    { id: 'attachments', level: 'ok' },
    { id: 'database', level: 'critical' },
  ]);
  expect(overview.plans).toEqual([]);
});

it('reads one level at a time and keeps gaps', async () => {
  const { account, headers } = await signInOperator();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
    name: 'Example Space',
  });
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const at = (hours: number) => new Date(hour - hours * 3_600_000);
  await database.transaction().execute(async (trx) => {
    const rows = [
      sample('', '', 9),
      sample(workspace.id, '', 7),
      sample(workspace.id, space, 5),
      sample('gone', '', 2),
    ];
    await saveCapacity(trx, rows, at(5));
    await saveCapacity(trx, rows, at(0));
    const minute = at(3).getTime() / 60_000;
    await saveTraffic(trx, [
      { minute, workspaceId: '', spaceId: '', rx: 1, tx: 8 },
      { minute, workspaceId: workspace.id, spaceId: '', rx: 1, tx: 6 },
      { minute, workspaceId: workspace.id, spaceId: space, rx: 0, tx: 4 },
    ]);
  });
  const read = async (query: string) => {
    const response = await app.inject({
      url: base + 'series?' + query,
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    return usageSeriesSchema.parse(response.json());
  };

  const server = await read('range=24h');
  expect(Date.parse(server.to) - Date.parse(server.from)).toBe(86_400_000);
  expect(server.recorded).toEqual([5, 3, 0].map((h) => at(h).toISOString()));
  expect(server.capacity.map((row) => row.fileBytes)).toEqual([9, 9]);
  expect(server.traffic).toEqual([
    { at: at(3).toISOString(), rxBytes: 1, txBytes: 8 },
  ]);
  expect(server.children).toHaveLength(2);
  expect(server.children).toContainEqual(
    expect.objectContaining({ id: 'gone', name: null, txBytes: 0 })
  );

  const inWorkspace = await read('range=30d&workspaceId=' + workspace.id);
  expect(inWorkspace.minutes).toBe(1440);
  expect(inWorkspace.workspace?.name).toBeTruthy();
  expect(inWorkspace.children).toEqual([
    expect.objectContaining({
      id: space,
      name: 'Example Space',
      txBytes: 4,
      capacity: expect.objectContaining({ fileBytes: 5 }),
    }),
  ]);

  const inSpace = await read(
    `range=7d&workspaceId=${workspace.id}&spaceId=${space}`
  );
  expect(inSpace.space?.name).toBe('Example Space');
  expect(inSpace.children).toEqual([]);
  expect(inSpace.traffic.map((row) => row.txBytes)).toEqual([4]);

  for (const query of ['range=2d', 'range=7d&spaceId=' + space])
    expect(
      (await app.inject({ url: base + 'series?' + query, headers })).statusCode
    ).toBe(400);
});

it('lists every measure, one history, and the readings themselves', async () => {
  const { headers } = await signInOperator();
  const at = new Date(Date.now() - 60_000);
  await database.transaction().execute(async (trx) => {
    await saveReadings(trx, [
      {
        at: at.toISOString(),
        startedAt: at.toISOString(),
        seconds: 30,
        measured: { people: 3, 'app.cpu': 45_000_000 },
      },
    ]);
    await rollUpMeasurements(trx);
  });
  const get = (path: string) => app.inject({ url: base + path, headers });
  const { measures } = serverMeasurementsSchema.parse(
    (await get('measurements?range=30d')).json()
  );
  expect(measures.map(({ id }) => id)).toEqual(Object.keys(serverMeasures));
  // Nothing about the rest of the server.
  expect(measures.some(({ id }) => id.startsWith('server.'))).toBe(false);
  expect(measures.find(({ id }) => id === 'app.cpu')).toMatchObject({
    average: 1.5,
    peak: 1.5,
    total: 45_000_000,
  });
  const { points } = serverMeasurementPointsSchema.parse(
    (await get('measurements/points?range=7d&measure=people')).json()
  );
  expect(points).toEqual([expect.objectContaining({ average: 3, peak: 3 })]);

  const file = await get(
    'readings.csv?' +
      new URLSearchParams({
        from: new Date(at.getTime() - 3_600_000).toISOString(),
        to: new Date().toISOString(),
      })
  );
  expect(file.headers['content-type']).toBe('text/csv; charset=utf-8');
  expect(file.headers['content-disposition']).toMatch(
    /^attachment; filename="server-readings-.+\.csv"$/
  );
  expect(file.body).toContain(
    at.toISOString() +
      ',' +
      at.toISOString().slice(0, -1).replace('T', ' ') +
      ',Application container,CPU,45000000,µs,Counted in these seconds,30,'
  );
  for (const path of [
    'measurements',
    'measurements?range=2d',
    'measurements/points?range=7d',
    'measurements/points?range=7d&measure=other',
    'readings.csv',
    'readings.csv?from=2026-01-02T00:00:00.000Z&to=2026-01-01T00:00:00.000Z',
    'readings.csv?from=2020-01-01T00:00:00.000Z&to=2026-01-01T00:00:00.000Z',
  ])
    expect((await get(path)).statusCode, path).toBe(400);
});
