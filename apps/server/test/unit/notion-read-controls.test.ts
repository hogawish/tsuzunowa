import { beforeAll, afterAll, beforeEach, expect, it, vi } from 'vitest';

import { db, close, concurrent } from '../helpers/notion-rate-database';

vi.mock('@colanode/server/data/database', async () => ({
  database: (await import('../helpers/notion-rate-database')).db,
}));
const controls = await import('@colanode/server/lib/notion-read-controls');
const identity = {
  bot_id: '11111111111141118111111111111111',
  external_workspace_id: '22222222222242228222222222222222',
};
const self = {
  id: '11111111-1111-4111-8111-111111111111',
  type: 'bot',
  bot: { workspace_id: '22222222-2222-4222-8222-222222222222' },
};
const request = vi.fn(async () => Response.json(self));
beforeAll(async () => {
  await db.schema
    .createTable('notion_read_budgets')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('next_at', 'timestamptz', (c) =>
      c.notNull().defaultTo(new Date(0))
    )
    .addColumn('blocked', 'boolean', (c) => c.notNull().defaultTo(false))
    .addColumn('version', 'integer', (c) => c.notNull().defaultTo(1))
    .addColumn('probe_id', 'text')
    .addColumn('probe_until', 'timestamptz')
    .execute();
  await db.schema
    .createTable('notion_connection_identities')
    .addColumn('connection_id', 'text', (c) => c.primaryKey())
    .addColumn('secret_version', 'text')
    .addColumn('credential_key', 'text')
    .addColumn('bot_id', 'text')
    .addColumn('external_workspace_id', 'text')
    .execute();
});
beforeEach(async () => {
  await db.deleteFrom('notion_read_budgets').execute();
  request.mockReset();
  request.mockImplementation(async () => Response.json(self));
  vi.stubGlobal('fetch', request);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await close();
});

it('persists blocked across clients and aliases; enabling or automatic/manual retry cannot issue HTTP', async () => {
  request.mockImplementationOnce(async () =>
    Response.json(
      {
        message: 'private@example.test',
        additional_data: { rate_limit_reason: 'public_api_request_blocked' },
      },
      { status: 429 }
    )
  );
  await expect(
    controls.controlledNotionApi('dummy-one', identity).get('/pages/a')
  ).rejects.toMatchObject({ blocked: true });
  const persisted = await db
    .selectFrom('notion_read_budgets')
    .selectAll()
    .where('id', '=', 'bot/' + identity.bot_id)
    .executeTakeFirstOrThrow();
  expect(persisted.blocked).toBe(true);
  // A fresh adapter has no in-memory state to inherit.
  await expect(
    controls.controlledNotionApi('dummy-alias', identity).get('/users/me')
  ).rejects.toMatchObject({ blocked: true });
  expect(request).toHaveBeenCalledTimes(1);
  await expect(controls.probeNotionIdentity('dummy-one')).rejects.toMatchObject(
    { blocked: true }
  );
  expect(
    (
      await controls.notionReadStatus(
        'missing',
        'no-secret',
        controls.credentialKey('dummy-one')
      )
    ).restricted
  ).toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
  request.mockImplementationOnce(async () =>
    Response.json(
      { additional_data: { rate_limit_reason: 'public_api_request_blocked' } },
      { status: 429 }
    )
  );
  await expect(
    controls.revalidateNotionIdentity('dummy-one', identity)
  ).rejects.toMatchObject({ blocked: true });
  expect(request).toHaveBeenCalledTimes(2);
  await controls.revalidateNotionIdentity('dummy-one', identity);
  expect(request).toHaveBeenCalledTimes(3);
  await controls.controlledNotionApi('dummy-alias', identity).get('/pages/a');
  expect(request).toHaveBeenCalledTimes(4);
});

it('explicitly restores a legacy person/PAT read without inventing a bot workspace identity', async () => {
  const token = 'synthetic-person-credential';
  await db
    .insertInto('notion_read_budgets')
    .values({ id: controls.credentialKey(token), blocked: true })
    .execute();
  await expect(controls.probeNotionIdentity(token)).rejects.toMatchObject({
    blocked: true,
  });
  request.mockImplementationOnce(async () =>
    Response.json({
      id: '33333333-3333-4333-8333-333333333333',
      type: 'person',
      person: { email: 'private@example.test' },
    })
  );
  const result = await controls.revalidateNotionIdentity(token);
  expect(controls.externalIdentity(result)).toBeNull();
  expect(JSON.stringify(result)).not.toContain('@');
  expect(request).toHaveBeenCalledTimes(1);
  expect(
    (
      await controls.notionReadStatus(
        'missing',
        'not-a-secret',
        controls.credentialKey(token)
      )
    ).restricted
  ).toBe(false);
});

it('permits one explicit legacy probe and refuses concurrent alias probes or an old success after a newer restriction', async () => {
  const token = 'legacy-blocked';
  await db
    .insertInto('notion_read_budgets')
    .values({ id: controls.credentialKey(token), blocked: true })
    .execute();
  await expect(controls.probeNotionIdentity(token)).rejects.toMatchObject({
    blocked: true,
  });
  expect(request).not.toHaveBeenCalled();
  const learned = await controls.revalidateNotionIdentity(token);
  expect(controls.externalIdentity(learned)).toBe(
    controls.externalIdentity(identity)
  );
  expect(request).toHaveBeenCalledTimes(1);
  const keys = {
    connection: 'bot/' + identity.bot_id,
    credential: controls.credentialKey(token),
    workspace: 'workspace/' + identity.external_workspace_id,
    endpoint: 'workspace/' + identity.external_workspace_id + '/read',
    all: [],
  };
  await controls.noteNotionRate(keys, {
    blocked: true,
    retryAt: 0,
    scope: 'connection',
  });
  let release!: () => void;
  request.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return Response.json(self);
  });
  const first = controls.revalidateNotionIdentity(token, identity);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  await expect(
    controls.revalidateNotionIdentity('another-alias-token', identity)
  ).rejects.toMatchObject({ blocked: false });
  expect(request).toHaveBeenCalledTimes(2);
  await controls.noteNotionRate(keys, {
    blocked: true,
    retryAt: 0,
    scope: 'connection',
  });
  const stale = expect(first).rejects.toThrow(
    'connection-revalidation-changed'
  );
  release();
  await stale;
  await expect(
    controls.controlledNotionApi(token, identity).get('/pages/a')
  ).rejects.toMatchObject({ blocked: true });
  expect(request).toHaveBeenCalledTimes(2);
});

it('persists long workspace Retry-After and defers aliases and explicit probes without holding a transaction or making HTTP', async () => {
  request.mockImplementationOnce(async () =>
    Response.json(
      {
        additional_data: {
          rate_limit_reason: 'public_api_space_request_rate_limit',
        },
      },
      { status: 429, headers: { 'Retry-After': '73' } }
    )
  );
  const started = Date.now();
  await expect(
    controls
      .controlledNotionApi('dummy-one', identity)
      .get('/data_sources/a/query', { query: {} })
  ).rejects.toMatchObject({ blocked: false, scope: 'workspace' });
  expect(Date.now() - started).toBeLessThan(2000);
  const second = { ...identity, bot_id: '33333333333343338333333333333333' };
  await expect(
    controls.controlledNotionApi('dummy-two', second).get('/pages/b')
  ).rejects.toMatchObject({ blocked: false });
  await expect(
    controls.revalidateNotionIdentity('dummy-one', identity)
  ).rejects.toMatchObject({ blocked: false });
  expect(request).toHaveBeenCalledTimes(1);
  const budget = await db
    .selectFrom('notion_read_budgets')
    .selectAll()
    .where('id', '=', 'workspace/' + identity.external_workspace_id)
    .executeTakeFirstOrThrow();
  expect(budget.next_at.getTime()).toBeGreaterThan(started + 70000);
  expect(JSON.stringify(budget)).not.toContain('dummy');
});

it('preserves provider deadlines when a shorter later response arrives and handles legacy unknown identities conservatively', async () => {
  request.mockImplementationOnce(async () =>
    Response.json(
      { additional_data: { rate_limit_reason: 'future_reason' } },
      { status: 429, headers: { 'Retry-After': '65' } }
    )
  );
  await expect(
    controls.controlledNotionApi('legacy').get('/users/me')
  ).rejects.toMatchObject({ blocked: false });
  await expect(
    controls.controlledNotionApi('legacy').get('/pages/a')
  ).rejects.toMatchObject({ blocked: false });
  expect(request).toHaveBeenCalledTimes(1);
  expect(
    controls.externalIdentity({ bot_id: null, external_workspace_id: null })
  ).toBeNull();
});

it.skipIf(!concurrent)(
  'atomically shares slots across independent workers/aliases and workspace/endpoint identities',
  async () => {
    const times: number[] = [];
    request.mockImplementation(async () => {
      times.push(Date.now());
      return Response.json(self);
    });
    const results = await Promise.allSettled([
      controls.controlledNotionApi('alias-one', identity).get('/pages/a'),
      controls.controlledNotionApi('alias-two', identity).get('/pages/b'),
      controls
        .controlledNotionApi('other-bot', {
          ...identity,
          bot_id: '33333333333343338333333333333333',
        })
        .get('/data_sources/a/query', { query: {} }),
    ]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    times.sort((a, b) => a - b);
    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(325);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(325);
  }
);
