import { randomBytes, randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { beforeAll, afterAll, beforeEach, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  UserStatus,
  AccountStatus,
  WorkspaceStatus,
  type WorkspaceRole,
} from '@colanode/core';
import { NotionRateError } from '@colanode/notion-migration/notion-api';
import { createNodesTable } from '@colanode/server/data/migrations/00005-create-nodes-table';
import { createNodeUpdatesTable } from '@colanode/server/data/migrations/00006-create-node-updates-table';
import { createNodePathsTable } from '@colanode/server/data/migrations/00010-create-node-paths-table';
import { createNotionMigrations } from '@colanode/server/data/migrations/00045-create-notion-migrations';
import { createNotionSync } from '@colanode/server/data/migrations/00053-create-notion-sync';
import type { WorkspaceContext } from '@colanode/server/types/api';

import { db, pg, concurrent, raceQuery } from '../helpers/notion-sync-database';

const mocks = vi.hoisted(() => ({
  key: Buffer.alloc(32, 3).toString('base64'),
  addJob: vi.fn(),
  publish: vi.fn(),
  lostLease: false,
  busyMigrationLock: false,
  activeMigrationLocks: 0,
}));
vi.mock('@colanode/server/data/database', async () => ({
  database: (await import('../helpers/notion-sync-database')).db,
  withMigrationLock: async (
    _key: string,
    work: (assertLease: () => Promise<void>) => Promise<unknown>
  ) => {
    if (mocks.busyMigrationLock) return null;
    mocks.activeMigrationLocks++;
    try {
      return {
        result: await work(async () => {
          if (mocks.lostLease) throw new Error('migration-lock-lost');
        }),
      };
    } finally {
      mocks.activeMigrationLocks--;
    }
  },
}));
// The normal server suite also loads setup-env.ts. This portable fixture owns
// its own database and never needs the suite's shared Redis connection.
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: { quit: async () => {} },
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: {
    chat: { enabled: true },
    notionMigration: { encryptionKey: mocks.key },
  },
}));
vi.mock('@colanode/server/services/job-service', () => ({
  jobService: { addJob: mocks.addJob },
}));
vi.mock('@colanode/server/lib/storage', () => ({ storage: {} }));
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));
vi.mock('@colanode/server/lib/event-bus', () => ({
  eventBus: { publish: mocks.publish, subscribe: () => '' },
}));
vi.mock('@colanode/server/lib/groups', () => ({
  getUserSpaceGroupRoles: async () => ({}),
  strongestRole: (a: string | null, b: string | null) => a ?? b,
}));
// Field/ACL regression tests isolate the provider rate clock. Persistent rate
// coordination is exercised separately against the actual control module.
vi.mock('@colanode/server/lib/notion-read-controls', async (original) => {
  const actual =
    await original<
      typeof import('@colanode/server/lib/notion-read-controls')
    >();
  const { createNotionApi } =
    await import('@colanode/notion-migration/notion-api');
  return {
    ...actual,
    controlledNotionApi: (
      token: string,
      _identity: unknown,
      beforeRead?: () => Promise<void>
    ) => createNotionApi(token, { beforeRequest: beforeRead }),
  };
});

const { notionMigrationRoutes } =
  await import('@colanode/server/api/client/routes/workspaces/notion-migrations');
const migration = await import('@colanode/server/lib/notion-migrations');
const sync = await import('@colanode/server/lib/notion-sync');
const syncTargets = await import('@colanode/server/lib/notion-sync-targets');
const nodes = await import('@colanode/server/lib/nodes');
const syncWrite = await import('@colanode/server/lib/notion-sync-write');
const readControls = await import('@colanode/server/lib/notion-read-controls');
const { encryptNotionToken, decryptNotionToken, matchKey } =
  await import('@colanode/server/lib/notion-migration-plan');
const workspaceId = generateId(IdType.Workspace),
  actorId = generateId(IdType.User),
  memberId = generateId(IdType.User);
const rootId = generateId(IdType.Space),
  databaseId = generateId(IdType.Database),
  recordId = generateId(IdType.Record);
const keyField = generateId(IdType.Field),
  statusField = generateId(IdType.Field),
  ownerField = generateId(IdType.Field);
const sourceDb = 'a'.repeat(32),
  sourceId = 'b'.repeat(32),
  sourceRow = 'c'.repeat(32),
  otherSourceRow = 'f'.repeat(32),
  sourceView = 'd'.repeat(32);
let role: WorkspaceRole = 'owner';
let memberEmail = 'member@example.test';
let edited = '2026-12-15T00:00:00.000Z';
let duplicate = false;
let loseWriteReply = false;
let revokeOnRowRead = false;
let loseLeaseOnRowRead = false;
let unsupportedFilter = false;
let keyValue = 'KEY-1';
let queryIncomplete = false;
let sourceOffline = false;
let stopConnectionOnQuery = false;
let hideRichText = false;
let sourceTitle: string | null = null;
let extraFormula = false;
let beforeRowReturn: (() => Promise<void>) | null = null;
const connectionId = generateId(IdType.Job);
const app = Fastify();
app.setSerializerCompiler(serializerCompiler);
app.setValidatorCompiler(validatorCompiler);
app.decorateRequest('workspace');
app.addHook('onRequest', async (request) => {
  request.workspace = {
    id: workspaceId,
    status: WorkspaceStatus.Active,
    user: { id: actorId, role, accountId: 'synthetic-account', groupRoles: {} },
  } as WorkspaceContext;
});
app.register(notionMigrationRoutes, {
  prefix: '/:workspaceId/notion-migrations',
});
const base = `/${workspaceId}/notion-migrations`;
const propertyDefinitions = {
  Key: { id: 'key', name: 'Key', type: 'rich_text' },
  Status: {
    id: 'status',
    name: 'Status',
    type: 'status',
    status: { options: [{ id: 'option', name: 'Open', color: 'green' }] },
  },
  Owner: { id: 'owner', name: 'Owner', type: 'people' },
};
const sourceDatabase = () => ({
  object: 'data_source',
  id: sourceId,
  parent: { database_id: sourceDb },
  properties: {
    ...propertyDefinitions,
    ...(sourceTitle !== null && {
      Title: { id: 'title', name: 'Task', type: 'title' },
    }),
    ...(extraFormula && {
      Computed: { id: 'computed', name: 'Computed', type: 'formula' },
    }),
  },
});
const row = (id = sourceRow) => ({
  object: 'page',
  id,
  last_edited_time: edited,
  parent: { data_source_id: sourceId },
  properties: {
    ...(sourceTitle !== null && {
      Title: {
        id: 'title',
        type: 'title',
        title: [{ plain_text: sourceTitle }],
      },
    }),
    Key: {
      id: 'key',
      type: 'rich_text',
      ...(!hideRichText && { rich_text: [{ plain_text: keyValue }] }),
    },
    Status: {
      id: 'status',
      type: 'status',
      status: { id: 'option', name: 'Open' },
    },
    Owner: {
      id: 'owner',
      type: 'people',
      people: [
        { id: 'e'.repeat(32), type: 'person', person: { email: memberEmail } },
      ],
    },
  },
});
const view = () => ({
  object: 'view',
  id: sourceView,
  parent: { database_id: sourceDb },
  data_source_id: sourceId,
  name: 'By status',
  type: 'board',
  ...(unsupportedFilter && {
    filter: { property: 'missing-property', rich_text: { equals: 'hidden' } },
  }),
  configuration: {
    group_by: { property_id: 'status', type: 'status', group_by: 'option' },
  },
});
const api = vi.fn(async (url: string | URL | Request) => {
  const path = new URL(String(url)).pathname;
  if (sourceOffline && path.startsWith('/v1/data_sources/'))
    return new Response(
      'private upstream response fixture-token member@example.test',
      { status: 403 }
    );
  let result: Record<string, unknown>;
  if (path === '/v1/users/me')
    result = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'bot',
      bot: { workspace_id: '22222222-2222-4222-8222-222222222222' },
    };
  else if (path === '/v1/databases/' + sourceDb)
    result = {
      object: 'database',
      data_sources: [{ id: sourceId, name: 'Test source' }],
    };
  else if (path === '/v1/data_sources/' + sourceId) result = sourceDatabase();
  else if (path === '/v1/data_sources/' + sourceId + '/query') {
    if (stopConnectionOnQuery)
      await db
        .updateTable('notion_connections')
        .set({ enabled: false })
        .where('id', '=', connectionId)
        .execute();
    result = {
      results: duplicate ? [row(), row(otherSourceRow)] : [row()],
      has_more: false,
      ...(queryIncomplete && { request_status: { type: 'incomplete' } }),
    };
  } else if (path === '/v1/views')
    result = { results: [{ id: sourceView }], has_more: false };
  else if (path === '/v1/views/' + sourceView) result = view();
  else if (path === '/v1/pages/' + sourceRow) {
    await beforeRowReturn?.();
    if (loseLeaseOnRowRead) mocks.lostLease = true;
    if (revokeOnRowRead)
      await nodes.updateNode({
        workspaceId,
        userId: actorId,
        nodeId: rootId,
        updater: (current) =>
          current.type === 'space'
            ? { ...current, collaborators: { [actorId]: 'viewer' } }
            : null,
      });
    result = row();
  } else if (path === '/v1/pages/' + otherSourceRow)
    result = row(otherSourceRow);
  else return new Response('{}', { status: 404 });
  return new Response(JSON.stringify({ ...result, request_id: randomUUID() }), {
    headers: { 'content-type': 'application/json' },
  });
});

beforeAll(async () => {
  await pg.exec(`CREATE TABLE accounts(id text PRIMARY KEY,status integer);
    CREATE TABLE workspaces(id varchar(30) PRIMARY KEY, status integer, kind text);
    CREATE TABLE users(id varchar(30) PRIMARY KEY, workspace_id varchar(30), account_id text, email text, status integer, role text);
    CREATE TABLE collaborations(collaborator_id text, node_id text, workspace_id text, role text, group_role text, created_at timestamptz, created_by text, updated_at timestamptz, updated_by text, deleted_at timestamptz, deleted_by text, PRIMARY KEY(collaborator_id,node_id));`);
  await createNodesTable.up!(db);
  await createNodeUpdatesTable.up!(db);
  await createNodePathsTable.up!(db);
  await createNotionMigrations.up!(db);
  await createNotionSync.up!(db);
  await db
    .insertInto('accounts')
    .values({ id: 'synthetic-account', status: AccountStatus.Active } as never)
    .execute();
  await db
    .insertInto('workspaces')
    .values({
      id: workspaceId,
      status: WorkspaceStatus.Active,
      kind: 'personal',
    } as never)
    .execute();
  await db
    .insertInto('notion_connections')
    .values({
      id: connectionId,
      workspace_id: workspaceId,
      name: 'Fixture connection',
      secret: encryptNotionToken('fixture-token', mocks.key, workspaceId),
      enabled: true,
    })
    .execute();
  await db
    .insertInto('users')
    .values([
      {
        id: actorId,
        workspace_id: workspaceId,
        account_id: 'synthetic-account',
        status: UserStatus.Active,
        role: 'collaborator',
        email: 'actor@example.test',
      },
      {
        id: memberId,
        workspace_id: workspaceId,
        account_id: 'member',
        status: UserStatus.Active,
        role: 'collaborator',
        email: 'Member@Example.Test',
      },
    ] as never)
    .execute();
  await nodes.createNode({
    nodeId: rootId,
    rootId,
    workspaceId,
    userId: actorId,
    attributes: {
      type: 'space',
      name: 'Fixture',
      visibility: 'private',
      collaborators: { [actorId]: 'editor' },
    },
  });
  await nodes.createNode({
    nodeId: databaseId,
    rootId,
    workspaceId,
    userId: actorId,
    attributes: {
      type: 'database',
      parentId: rootId,
      name: 'Imported',
      fields: Object.fromEntries(
        [
          [keyField, 'Key'],
          [statusField, 'Status'],
          [ownerField, 'Owner'],
        ].map(([id, name], index) => [
          id,
          { id, name, type: 'text', index: 'a' + index },
        ])
      ),
    },
  });
  await nodes.createNode({
    nodeId: recordId,
    rootId,
    workspaceId,
    userId: actorId,
    attributes: {
      type: 'record',
      parentId: databaseId,
      databaseId,
      name: 'Original body owner',
      fields: {
        [keyField]: { type: 'text', value: 'KEY-1' },
        [statusField]: { type: 'text', value: 'Open' },
        [ownerField]: { type: 'text', value: 'original text' },
      },
    },
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  await db
    .updateTable('users')
    .set({ status: UserStatus.Active })
    .where('id', '=', memberId)
    .execute();
  beforeRowReturn = null;
  await db
    .updateTable('users')
    .set({ role: 'owner' })
    .where('id', '=', actorId)
    .execute();
  await db.deleteFrom('notion_read_budgets').execute();
  const connection = await db
    .selectFrom('notion_connections')
    .select('secret')
    .where('id', '=', connectionId)
    .executeTakeFirstOrThrow();
  await db
    .insertInto('notion_connection_identities')
    .values({
      connection_id: connectionId,
      secret_version: readControls.secretVersion(connection.secret),
      bot_id: '1'.repeat(32),
      external_workspace_id: '2'.repeat(32),
    })
    .onConflict((c) =>
      c.column('connection_id').doUpdateSet({
        secret_version: readControls.secretVersion(connection.secret),
        bot_id: '1'.repeat(32),
        external_workspace_id: '2'.repeat(32),
      })
    )
    .execute();
  await db
    .updateTable('accounts')
    .set({ status: AccountStatus.Active })
    .where('id', '=', 'synthetic-account')
    .execute();
  mocks.busyMigrationLock = false;
  keyValue = 'KEY-1';
  queryIncomplete = false;
  sourceOffline = false;
  stopConnectionOnQuery = false;
  hideRichText = false;
  sourceTitle = null;
  extraFormula = false;
  mocks.lostLease = false;
  loseLeaseOnRowRead = false;
  unsupportedFilter = false;
  role = 'owner';
  duplicate = false;
  revokeOnRowRead = false;
  memberEmail = 'member@example.test';
  edited = '2026-12-15T00:00:00.000Z';
  vi.stubGlobal('fetch', api);
  api.mockClear();
  await db.deleteFrom('notion_sync_targets').execute();
  await db.deleteFrom('notion_sync_settings').execute();
  await db.deleteFrom('notion_migration_runs').execute();
  await db
    .updateTable('notion_connections')
    .set({ enabled: true })
    .where('id', '=', connectionId)
    .execute();
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: databaseId,
    updater: (current) =>
      current.type === 'database'
        ? {
            ...current,
            fields: Object.fromEntries(
              [
                [keyField, 'Key'],
                [statusField, 'Status'],
                [ownerField, 'Owner'],
              ].map(([id, name], index) => [
                id,
                { id, name, type: 'text', index: 'a' + index },
              ])
            ),
          }
        : null,
  });
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: recordId,
    updater: (current) =>
      current.type === 'record'
        ? {
            ...current,
            publicationId: undefined,
            locked: undefined,
            fields: {
              [keyField]: { type: 'text', value: 'KEY-1' },
              [statusField]: { type: 'text', value: 'Open' },
              [ownerField]: { type: 'text', value: 'original text' },
            },
          }
        : null,
  });
  await db.deleteFrom('nodes').where('type', '=', 'database_view').execute();
});

async function syncedFixture() {
  sourceTitle = 'Notion baseline title';
  const run = await preview();
  await app.inject({
    method: 'POST',
    url: base + '/runs/' + run.id + '/apply',
    payload: { planHash: run.plan_hash },
  });
  await migration.executeNotionMigration(run.id);
  const linked = await app.inject({
    method: 'POST',
    url: base + '/sync/link',
    payload: {
      runId: run.id,
      confirmBaselineOnly: true,
      confirmSourceDelegation: true,
    },
  });
  expect(linked.statusCode, linked.body).toBe(200);
  const target = await syncTargets.loadSyncTarget(databaseId);
  await sync.executeNotionSync(target.active_run_id!);
  expect((await syncTargets.loadSyncTarget(databaseId)).baseline_complete).toBe(
    true
  );
  return target;
}
async function syncRecord() {
  const attrs = (await nodes.fetchNode(recordId))!.attributes;
  if (attrs.type !== 'record') throw Error('Not a record');
  return attrs;
}

it('lists readable metadata and permits stopping/deleting broken credentials even when encryption is unavailable', async () => {
  const brokenId = generateId(IdType.Job);
  await db
    .insertInto('notion_connections')
    .values({
      id: brokenId,
      workspace_id: workspaceId,
      name: 'Broken synthetic credential',
      secret: 'invalid-fixture-envelope',
      enabled: true,
    })
    .execute();
  const { config } = await import('@colanode/server/lib/config');
  const key = config.notionMigration.encryptionKey;
  try {
    for (const testKey of [
      key,
      undefined,
      Buffer.alloc(32, 9).toString('base64'),
    ]) {
      config.notionMigration.encryptionKey = testKey;
      const listed = await app.inject({
        method: 'GET',
        url: base + '/connections',
      });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(
        listed
          .json()
          .connections.find((item: { id: string }) => item.id === brokenId)
      ).toMatchObject({
        credentialsUnavailable: true,
        identityVerified: false,
      });
      expect(listed.body).not.toContain('invalid-fixture-envelope');
    }
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: base + '/connections/' + brokenId,
          payload: { enabled: false },
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: base + '/connections/' + brokenId,
          payload: { confirm: true },
        })
      ).statusCode
    ).toBe(200);
  } finally {
    config.notionMigration.encryptionKey = key;
    await db
      .deleteFrom('notion_connections')
      .where('id', '=', brokenId)
      .execute();
  }
});

it('rolls back connection registration if its identity cannot be saved', async () => {
  await pg.exec(
    "CREATE FUNCTION reject_fixture_identity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic identity persistence failure'; END $$; CREATE TRIGGER reject_fixture_identity BEFORE INSERT ON notion_connection_identities FOR EACH ROW EXECUTE FUNCTION reject_fixture_identity();"
  );
  try {
    const result = await app.inject({
      method: 'POST',
      url: base + '/connections',
      payload: {
        name: 'Atomic registration fixture',
        token: 'atomic-fixture-token',
      },
    });
    expect(result.statusCode).toBe(400);
    expect(
      await db
        .selectFrom('notion_connections')
        .select('id')
        .where('name', '=', 'Atomic registration fixture')
        .execute()
    ).toHaveLength(0);
  } finally {
    await pg.exec(
      'DROP TRIGGER reject_fixture_identity ON notion_connection_identities; DROP FUNCTION reject_fixture_identity();'
    );
  }
});

it('requeues a contended sync job without losing its run, then completes it when the lease is available', async () => {
  await syncedFixture();
  keyValue = 'AFTER-CONTENTION';
  edited = new Date().toISOString();
  const id = (await syncTargets.requestSync(databaseId, actorId))!;
  mocks.busyMigrationLock = true;
  api.mockClear();
  mocks.addJob.mockClear();
  await sync.executeNotionSync(id);
  expect((await migration.loadRun(id)).status).toBe('queued');
  expect(api).not.toHaveBeenCalled();
  expect(mocks.addJob.mock.calls.at(-1)?.[0]).toEqual({
    type: 'notion.sync',
    runId: id,
  });
  expect(mocks.addJob.mock.calls.at(-1)?.[1].delay).toBeGreaterThan(0);
  mocks.busyMigrationLock = false;
  await sync.executeNotionSync(id);
  expect((await migration.loadRun(id)).status).toBe('completed');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'AFTER-CONTENTION',
  });
});

it('does not let an old execution overwrite a newer worker’s rows, report, cursor or completed status', async () => {
  await syncedFixture();
  keyValue = 'NEW-OWNER';
  edited = new Date().toISOString();
  const id = (await syncTargets.requestSync(databaseId, actorId))!;
  let committed: unknown;
  const snapshot = async () => ({
    run: await migration.loadRun(id),
    target: await syncTargets.loadSyncTarget(databaseId),
    rows: await db.selectFrom('notion_sync_rows').selectAll().execute(),
    entries: await migration
      .migrationEntries(id)
      .selectAll()
      .orderBy('key')
      .execute(),
  });
  beforeRowReturn = async () => {
    beforeRowReturn = null;
    await sync.executeNotionSync(id); // simulate a fresh lease after the first session was lost
    committed = await snapshot();
    throw Error('Synthetic response from the old execution');
  };
  await sync.executeNotionSync(id);
  expect((await migration.loadRun(id)).execution).toBe(2);
  expect((await migration.loadRun(id)).status).toBe('completed');
  expect(await snapshot()).toEqual(committed);
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'NEW-OWNER',
  });
});

it('updates a text field while preserving an unchanged People value whose member is no longer active', async () => {
  await syncedFixture();
  const previous = await syncRecord();
  await db
    .updateTable('users')
    .set({ status: UserStatus.Removed })
    .where('id', '=', memberId)
    .execute();
  keyValue = 'INDEPENDENT-TEXT';
  edited = new Date().toISOString();
  const run = await nextSync();
  expect(run.status).toBe('completed');
  const after = await syncRecord();
  expect(after.fields[keyField]).toEqual({
    type: 'text',
    value: 'INDEPENDENT-TEXT',
  });
  for (const [key, value] of Object.entries(previous.fields))
    if (value.type === 'string_array') expect(after.fields[key]).toEqual(value);
});

it('automatically checkpoints one-time capture through a provider wait and resumes at the saved source page', async () => {
  const pages: string[] = [];
  let deferred = false;
  const controlled = vi
    .spyOn(readControls, 'controlledNotionApi')
    .mockImplementation((token, _identity, beforeRead) => {
      return {
        get: async <T>(
          path: string,
          options?: { query?: unknown; version?: string }
        ) => {
          await beforeRead?.();
          if (path.endsWith('/query')) {
            const cursor =
              (options?.query as { start_cursor?: string } | undefined)
                ?.start_cursor ?? '';
            pages.push(cursor);
            if (!cursor)
              return {
                results: [row()],
                has_more: true,
                next_cursor: 'second-page',
              } as T;
            if (!deferred) {
              deferred = true;
              const fault = new NotionRateError(false, Date.now() + 73000);
              fault.providerResponse = true;
              throw fault;
            }
            return { results: [], has_more: false } as T;
          }
          return (
            await api('https://api.notion.com/v1' + path)
          ).json() as Promise<T>;
        },
        paginate: async function* () {},
      };
    });
  try {
    const response = await app.inject({
      method: 'POST',
      url: base + '/preview',
      payload: {
        databaseId,
        connectionId,
        dataSourceId: sourceId,
        matchFields: { [keyField]: 'key' },
        approximateViews: [],
      },
    });
    const id = response.json().run.id;
    mocks.busyMigrationLock = true;
    await migration.executeNotionMigration(id);
    expect((await migration.loadRun(id)).status).toBe('queued');
    mocks.busyMigrationLock = false;
    await migration.executeNotionMigration(id);
    const waiting = await migration.loadRun(id);
    expect(waiting.status).toBe('queued');
    expect((waiting.config.capture as { cursor: string }).cursor).toBe(
      'second-page'
    );
    expect(mocks.activeMigrationLocks).toBe(0);
    await migration.executeNotionMigration(id);
    expect(pages).toEqual(['', 'second-page']);
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse(String(waiting.config.retryAt)) + 1000);
    try {
      await migration.executeNotionMigration(id);
    } finally {
      clock.mockRestore();
    }
    expect((await migration.loadRun(id)).status).toBe('ready');
    expect(pages).toEqual(['', 'second-page', 'second-page']);
    expect(
      await migration
        .migrationEntries(id)
        .select('key')
        .where('kind', '=', 'source')
        .execute()
    ).toHaveLength(1);
  } finally {
    controlled.mockRestore();
  }
});

it.skipIf(!concurrent).each(['grant', 'record-access'] as const)(
  'serializes concurrent %s revocation with an already authorized final record write',
  async (kind) => {
    await syncedFixture();
    keyValue = 'AUTHORIZED-PREFIX';
    edited = new Date().toISOString();
    let entered!: () => void, release!: () => void;
    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const continueWrite = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = syncWrite.applySyncRecord;
    const writer = vi
      .spyOn(syncWrite, 'applySyncRecord')
      .mockImplementationOnce((t, cp, id, record, lease, updater) =>
        original(
          t,
          cp,
          id,
          record,
          async () => {
            await lease();
            entered();
            await continueWrite;
          },
          updater
        )
      );
    const work = nextSync();
    await held;
    let revoked = false;
    const change = (
      kind === 'grant'
        ? raceQuery(
            'UPDATE notion_sync_targets SET grant_revoked=true WHERE database_id=$1',
            [databaseId]
          )
        : raceQuery(
            "UPDATE nodes SET attributes=jsonb_set(attributes,'{publicationId}',to_jsonb('synthetic-readonly'::text)) WHERE id=$1",
            [recordId]
          )
    ).then(() => {
      revoked = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(revoked).toBe(false);
    release();
    await change;
    await work;
    writer.mockRestore();
    expect((await syncRecord()).fields[keyField]).toEqual({
      type: 'text',
      value: 'AUTHORIZED-PREFIX',
    });
    if (kind === 'grant')
      await expect(
        syncTargets.requestSync(databaseId, actorId)
      ).rejects.toThrow('sync-source-approval-required');
  }
);

it('does not probe or overwrite a connection identity owned by another Workspace or a missing ID', async () => {
  const foreignWorkspace = generateId(IdType.Workspace),
    foreignId = generateId(IdType.Job);
  await db
    .insertInto('workspaces')
    .values({
      id: foreignWorkspace,
      status: WorkspaceStatus.Active,
      kind: 'personal',
    } as never)
    .execute();
  await db
    .insertInto('notion_connections')
    .values({
      id: foreignId,
      workspace_id: foreignWorkspace,
      name: 'Foreign synthetic',
      secret: encryptNotionToken('foreign-dummy', mocks.key, foreignWorkspace),
      enabled: true,
    })
    .execute();
  await db
    .insertInto('notion_connection_identities')
    .values({
      connection_id: foreignId,
      secret_version: 'private-fixture-version',
      bot_id: 'e'.repeat(32),
      external_workspace_id: 'f'.repeat(32),
    })
    .execute();
  const snapshot = await db
    .selectFrom('notion_connections')
    .innerJoin('notion_connection_identities', 'connection_id', 'id')
    .selectAll()
    .where('id', '=', foreignId)
    .executeTakeFirstOrThrow();
  api.mockClear();
  for (const id of [foreignId, generateId(IdType.Job)]) {
    const result = await app.inject({
      method: 'PATCH',
      url: base + '/connections/' + id,
      payload: {
        token: 'attacker-dummy',
        name: 'Overwrite attempt',
        enabled: false,
      },
    });
    expect(result.statusCode, result.body).toBe(404);
  }
  expect(api).not.toHaveBeenCalled();
  expect(
    await db
      .selectFrom('notion_connections')
      .innerJoin('notion_connection_identities', 'connection_id', 'id')
      .selectAll()
      .where('id', '=', foreignId)
      .executeTakeFirstOrThrow()
  ).toEqual(snapshot);
  await db
    .deleteFrom('workspaces')
    .where('id', '=', foreignWorkspace)
    .execute();
});

it('shows a credential-only legacy restriction and allows only explicit revalidation to restore it', async () => {
  await db
    .deleteFrom('notion_connection_identities')
    .where('connection_id', '=', connectionId)
    .execute();
  await db
    .insertInto('notion_read_budgets')
    .values({ id: readControls.credentialKey('fixture-token'), blocked: true })
    .execute();
  const listed = await app.inject({
    method: 'GET',
    url: base + '/connections',
  });
  expect(
    listed
      .json()
      .connections.find((row: { id: string }) => row.id === connectionId)
      .restricted
  ).toBe(true);
  api.mockClear();
  const normal = await app.inject({
    method: 'PATCH',
    url: base + '/connections/' + connectionId,
    payload: { token: 'fixture-token' },
  });
  expect(normal.statusCode).toBe(400);
  expect(api).not.toHaveBeenCalled();
  const explicit = await app.inject({
    method: 'POST',
    url: base + '/connections/' + connectionId + '/revalidate',
  });
  expect(explicit.statusCode, explicit.body).toBe(200);
  expect(api).toHaveBeenCalledTimes(1);
  expect(
    (await app.inject({ method: 'GET', url: base + '/connections' }))
      .json()
      .connections.find((row: { id: string }) => row.id === connectionId)
      .restricted
  ).toBe(false);
});

it('rotates more than 50 revoked targets out of the due page so a healthy database still syncs', async () => {
  const target = await syncedFixture();
  for (let i = 0; i < 50; i++)
    await db
      .insertInto('notion_sync_targets')
      .values({
        ...target,
        config: JSON.stringify(target.config),
        database_id: generateId(IdType.Database),
        active_run_id: null,
        policy: 'on',
        grant_revoked: true,
        baseline_complete: true,
        next_at: new Date(0),
      })
      .execute();
  await db
    .updateTable('notion_sync_targets')
    .set({ policy: 'on', next_at: new Date(1) })
    .where('database_id', '=', databaseId)
    .execute();
  keyValue = 'FAIR-SCHEDULE';
  edited = new Date().toISOString();
  await syncTargets.scanDueSyncTargets();
  await syncTargets.scanDueSyncTargets();
  const fresh = await syncTargets.loadSyncTarget(databaseId);
  expect(fresh.active_run_id).not.toBe(target.active_run_id);
  await sync.executeNotionSync(fresh.active_run_id!);
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'FAIR-SCHEDULE',
  });
});

it('checkpoints a long provider wait, releases the migration lease and coalesces manual retry without another HTTP job', async () => {
  await syncedFixture();
  const deadline = Date.now() + 73000;
  const fault = new NotionRateError(false, deadline, 'workspace');
  fault.providerResponse = true;
  const controlled = vi
    .spyOn(readControls, 'controlledNotionApi')
    .mockImplementationOnce(() => ({
      get: async () => {
        throw fault;
      },
      paginate: async function* () {},
    }));
  mocks.addJob.mockClear();
  const result = await nextSync();
  controlled.mockRestore();
  expect(result.status).toBe('queued');
  expect(Date.parse(String(result.config.retryAt))).toBe(deadline);
  expect(mocks.activeMigrationLocks).toBe(0);
  expect(mocks.addJob.mock.calls.at(-1)?.[1].delay).toBeGreaterThan(70000);
  const count = mocks.addJob.mock.calls.length;
  expect(await syncTargets.requestSync(databaseId, actorId)).toBe(result.id);
  expect(mocks.addJob.mock.calls.length).toBe(count);
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
});

it('retains the same checkpoint and deadline when delayed queue submission fails, then resumes explicitly', async () => {
  await syncedFixture();
  const deadline = Date.now() + 73000;
  const controlled = vi
    .spyOn(readControls, 'controlledNotionApi')
    .mockImplementationOnce(() => ({
      get: async () => {
        mocks.addJob.mockRejectedValueOnce(
          Error('synthetic queue unavailable')
        );
        const fault = new NotionRateError(false, deadline);
        fault.providerResponse = true;
        throw fault;
      },
      paginate: async function* () {},
    }));
  const result = await nextSync();
  controlled.mockRestore();
  expect(result.status).toBe('paused');
  expect(Date.parse(String(result.config.retryAt))).toBe(deadline);
  expect(mocks.activeMigrationLocks).toBe(0);
  const resumed = await syncTargets.requestSync(databaseId, actorId);
  expect(resumed).toBe(result.id);
  expect(mocks.addJob.mock.calls.at(-1)?.[1].delay).toBeGreaterThan(70000);
});

it('bounds a temporary failure burst with a longer cooldown and automatically resumes the same run without human action', async () => {
  await syncedFixture();
  await app.inject({
    method: 'PATCH',
    url: base + '/sync/' + databaseId,
    payload: { policy: 'on' },
  });
  const id = (await syncTargets.requestSync(databaseId))!;
  const run = await migration.loadRun(id);
  await db
    .updateTable('notion_migration_runs')
    .set({ config: JSON.stringify({ ...run.config, providerRetries: 4 }) })
    .where('id', '=', id)
    .execute();
  const deadline = Date.now() + 73000;
  const controlled = vi
    .spyOn(readControls, 'controlledNotionApi')
    .mockImplementationOnce(() => ({
      get: async () => {
        const fault = new NotionRateError(false, deadline);
        fault.providerResponse = true;
        throw fault;
      },
      paginate: async function* () {},
    }));
  await sync.executeNotionSync(id);
  controlled.mockRestore();
  const waiting = await migration.loadRun(id);
  expect(waiting.status).toBe('queued');
  expect(waiting.config.retryExhausted).toBe(true);
  expect(
    Date.parse(String(waiting.config.retryAt)) - Date.now()
  ).toBeGreaterThan(299000);
  expect((await syncTargets.loadSyncTarget(databaseId)).policy).toBe('on');
  mocks.addJob.mockClear();
  await syncTargets.scanDueSyncTargets();
  expect(mocks.addJob).not.toHaveBeenCalled();
  keyValue = 'AUTOMATIC-RECOVERY';
  edited = new Date(Date.parse(String(run.config.through)) - 1).toISOString();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.parse(String(waiting.config.retryAt)) + 1000);
    await syncTargets.scanDueSyncTargets();
    expect(mocks.addJob.mock.calls.at(-1)?.[0]).toEqual({
      type: 'notion.sync',
      runId: id,
    });
    await sync.executeNotionSync(id);
    expect((await migration.loadRun(id)).status).toBe('completed');
    expect((await migration.loadRun(id)).config.providerRetries).toBe(0);
    expect((await syncTargets.loadSyncTarget(databaseId)).policy).toBe('on');
    expect((await syncRecord()).fields[keyField]).toEqual({
      type: 'text',
      value: 'AUTOMATIC-RECOVERY',
    });
  } finally {
    vi.useRealTimers();
  }
});

it('keeps provider-blocked sync stopped after time passes while temporary failures can recover automatically', async () => {
  await syncedFixture();
  await app.inject({
    method: 'PATCH',
    url: base + '/sync/' + databaseId,
    payload: { policy: 'on' },
  });
  const id = (await syncTargets.requestSync(databaseId))!;
  await db
    .insertInto('notion_read_budgets')
    .values({ id: 'bot/' + '1'.repeat(32), blocked: true })
    .execute();
  api.mockClear();
  await sync.executeNotionSync(id);
  expect((await migration.loadRun(id)).status).toBe('paused');
  expect((await syncTargets.loadSyncTarget(databaseId)).policy).toBe('off');
  mocks.addJob.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 86400000);
    await syncTargets.scanDueSyncTargets();
    expect(mocks.addJob).not.toHaveBeenCalled();
    await expect(
      syncTargets.requestSync(databaseId, actorId)
    ).rejects.toMatchObject({ blocked: true });
    expect(api).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['record-access', 'grant', 'policy', 'account'] as const)(
  'stops before the final write when %s changes during the fresh source read',
  async (kind) => {
    await syncedFixture();
    keyValue = 'CHANGED';
    edited = new Date().toISOString();
    beforeRowReturn = async () => {
      if (kind === 'record-access')
        await nodes.updateNode({
          workspaceId,
          userId: actorId,
          nodeId: recordId,
          updater: (node) =>
            node.type === 'record'
              ? { ...node, publicationId: 'synthetic-read-only' }
              : null,
        });
      if (kind === 'grant')
        await db
          .updateTable('notion_sync_targets')
          .set({ grant_revoked: true })
          .where('database_id', '=', databaseId)
          .execute();
      if (kind === 'policy')
        expect(
          (
            await app.inject({
              method: 'PATCH',
              url: base + '/sync/' + databaseId,
              payload: { policy: 'off' },
            })
          ).statusCode
        ).toBe(200);
      if (kind === 'account')
        await db
          .updateTable('accounts')
          .set({ status: AccountStatus.Unverified })
          .where('id', '=', 'synthetic-account')
          .execute();
    };
    const result = await nextSync();
    expect(result.status).toBe('paused');
    expect((await syncRecord()).fields[keyField]).toEqual({
      type: 'text',
      value: 'KEY-1',
    });
  }
);

it('requires admin source delegation and a verified identity without changing the one-time editor path', async () => {
  const run = await preview();
  await app.inject({
    method: 'POST',
    url: base + '/runs/' + run.id + '/apply',
    payload: { planHash: run.plan_hash },
  });
  await migration.executeNotionMigration(run.id);
  const payload = {
    runId: run.id,
    confirmBaselineOnly: true,
    confirmSourceDelegation: true,
  };
  role = 'collaborator';
  expect(
    (await app.inject({ method: 'POST', url: base + '/sync/link', payload }))
      .statusCode
  ).toBe(404);
  role = 'owner';
  await db
    .deleteFrom('notion_connection_identities')
    .where('connection_id', '=', connectionId)
    .execute();
  expect(
    (await app.inject({ method: 'POST', url: base + '/sync/link', payload }))
      .statusCode
  ).toBe(400);
  expect(
    await db.selectFrom('notion_sync_targets').selectAll().execute()
  ).toHaveLength(0);
});

it('revokes source approval for both modes and rejects actor substitution or token changes before HTTP', async () => {
  await syncedFixture();
  api.mockClear();
  await expect(syncTargets.requestSync(databaseId, memberId)).rejects.toThrow(
    'sync-source-approval-required'
  );
  expect(api).not.toHaveBeenCalled();
  const revoked = await app.inject({
    method: 'POST',
    url: base + '/sync/' + databaseId + '/revoke',
    payload: { confirm: true },
  });
  expect(revoked.statusCode, revoked.body).toBe(200);
  await expect(syncTargets.requestSync(databaseId, actorId)).rejects.toThrow(
    'sync-source-approval-required'
  );
  await expect(syncTargets.requestSync(databaseId)).rejects.toThrow(
    'sync-source-approval-required'
  );
  expect(api).not.toHaveBeenCalled();
  await db
    .updateTable('notion_sync_targets')
    .set({ grant_revoked: false })
    .where('database_id', '=', databaseId)
    .execute();
  const original = (
    await db
      .selectFrom('notion_connections')
      .select('secret')
      .where('id', '=', connectionId)
      .executeTakeFirstOrThrow()
  ).secret;
  await db
    .updateTable('notion_connections')
    .set({
      secret: encryptNotionToken('rotated-synthetic', mocks.key, workspaceId),
    })
    .where('id', '=', connectionId)
    .execute();
  await expect(syncTargets.requestSync(databaseId, actorId)).rejects.toThrow(
    'sync-source-approval-required'
  );
  expect(api).not.toHaveBeenCalled();
  await db
    .updateTable('notion_connections')
    .set({ secret: original })
    .where('id', '=', connectionId)
    .execute();
});
async function nextSync(dryRun = false) {
  const r = await app.inject({
    method: 'POST',
    url: base + '/sync/' + databaseId + '/run',
    payload: { dryRun },
  });
  expect(r.statusCode, r.body).toBe(200);
  const id = r.json().runId as string;
  await sync.executeNotionSync(id);
  return migration.loadRun(id);
}
it('adopts verified row mappings without writes, previews changes, then applies manual sync with auto OFF', async () => {
  const before = await syncRecord();
  await syncedFixture();
  const baseline = await syncTargets.loadSyncTarget(databaseId);
  expect(baseline.policy).toBe('off');
  const savedBaseline = await db
    .selectFrom('notion_sync_rows')
    .select('data')
    .where('database_id', '=', databaseId)
    .executeTakeFirstOrThrow();
  expect(JSON.stringify(savedBaseline.data)).not.toContain('KEY-1');
  expect(JSON.stringify(savedBaseline.data)).not.toContain(
    'Notion baseline title'
  );
  expect(JSON.stringify(savedBaseline.data)).not.toContain(memberEmail);
  expect((await syncRecord()).fields[keyField]).toEqual(
    before.fields[keyField]
  );
  expect(await syncTargets.requestSync(databaseId)).toBeNull();
  keyValue = 'KEY-2';
  sourceTitle = 'Updated in Notion';
  edited = new Date().toISOString();
  const previewRun = await nextSync(true);
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
  expect((await syncTargets.loadSyncTarget(databaseId)).cursor).toBe(
    baseline.cursor
  );
  const planned = await migration
    .migrationEntries(previewRun.id)
    .selectAll()
    .where('kind', '=', 'operation')
    .execute();
  expect(planned.map((x) => x.state)).toEqual(['planned']);
  const applied = await nextSync();
  expect(applied.status).toBe('completed');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-2',
  });
  expect((await syncRecord()).fields[ownerField]).toEqual({
    type: 'text',
    value: 'original text',
  });
  expect((await syncRecord()).name).toBe('Updated in Notion');
  const report = await app.inject({
    url: base + '/runs/' + applied.id + '/report',
  });
  expect(report.json()).toMatchObject({
    mode: 'api',
    phase: 'sync',
    status: 'verified',
    counts: { records: 1 },
  });
  expect(report.body).not.toContain('fixture-token');
  expect(report.body).not.toContain(memberEmail);
  const again = await nextSync();
  expect(
    await migration
      .migrationEntries(again.id)
      .selectAll()
      .where('kind', '=', 'operation')
      .execute()
  ).toHaveLength(0);
});

it('preserves a local edit, reports a conflict and retains the source window for later repair', async () => {
  await syncedFixture();
  const cursor = (await syncTargets.loadSyncTarget(databaseId)).cursor;
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: recordId,
    updater: (r) =>
      r.type === 'record'
        ? {
            ...r,
            fields: {
              ...r.fields,
              [keyField]: { type: 'text', value: 'LOCAL' },
            },
          }
        : null,
  });
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  const result = await nextSync();
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'LOCAL',
  });
  expect((await syncTargets.loadSyncTarget(databaseId)).cursor).toBe(cursor);
  expect(
    (
      await migration
        .migrationEntries(result.id)
        .select('data')
        .where('kind', '=', 'difference')
        .execute()
    ).some((x) => x.data.code === 'sync-destination-changed')
  ).toBe(true);
  // A human can resolve a conflict to the source value; the next scan confirms
  // it without an automatic overwrite or a second Notion edit.
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: recordId,
    updater: (r) =>
      r.type === 'record'
        ? {
            ...r,
            fields: {
              ...r.fields,
              [keyField]: { type: 'text', value: 'KEY-2' },
            },
          }
        : null,
  });
  const repaired = await nextSync();
  expect(
    await migration
      .migrationEntries(repaired.id)
      .selectAll()
      .where('kind', '=', 'difference')
      .execute()
  ).toHaveLength(0);
  expect((await syncTargets.loadSyncTarget(databaseId)).cursor).not.toBe(
    cursor
  );
});

const setLocked = (nodeId: string, locked: boolean) =>
  nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId,
    updater: (current) =>
      current.type === 'record' || current.type === 'database'
        ? { ...current, locked }
        : null,
  });
const entriesOf = async (runId: string, kind: string) =>
  migration
    .migrationEntries(runId)
    .selectAll()
    .where('kind', '=', kind)
    .execute();
const editInNotion = (value: string) => {
  keyValue = value;
  edited = new Date().toISOString();
};
const key = (value: string) => ({ type: 'text', value });

it('skips a locked row, writes the others, and catches up once it is unlocked', async () => {
  await syncedFixture();
  const cursor = (await syncTargets.loadSyncTarget(databaseId)).cursor;
  const otherId = generateId(IdType.Record);
  const first = await syncRecord();
  await nodes.createNode({
    nodeId: otherId,
    rootId,
    workspaceId,
    userId: actorId,
    attributes: { ...first, name: first.name },
  });
  try {
    const binding = await db
      .selectFrom('notion_sync_rows')
      .selectAll()
      .where('source_id', '=', sourceRow)
      .executeTakeFirstOrThrow();
    await db
      .insertInto('notion_sync_rows')
      .values({
        ...binding,
        data: JSON.stringify(binding.data),
        source_id: otherSourceRow,
        destination_id: otherId,
      })
      .execute();
    const other = async () => {
      const { attributes } = (await nodes.fetchNode(otherId))!;
      return attributes.type === 'record' && attributes.fields[keyField];
    };
    duplicate = true;
    await setLocked(recordId, true);
    editInNotion('KEY-2');

    const preview = await nextSync(true);
    expect(
      (await entriesOf(preview.id, 'operation')).map((x) => x.destination_id)
    ).toEqual([otherId]);
    expect(
      (await entriesOf(preview.id, 'difference')).map((x) => x.data)
    ).toMatchObject([{ code: 'sync-destination-locked' }]);

    const run = await nextSync();
    expect(run.status).toBe('completed');
    expect(await other()).toEqual(key('KEY-2'));
    expect((await syncRecord()).fields[keyField]).toEqual(key('KEY-1'));
    expect(
      (await entriesOf(run.id, 'difference')).map((x) => x.data)
    ).toMatchObject([
      {
        code: 'sync-destination-locked',
        source: { id: sourceRow },
        destination: { id: recordId },
      },
    ]);
    expect((await syncTargets.loadSyncTarget(databaseId)).cursor).toEqual(
      cursor
    );

    editInNotion('KEY-3');
    expect((await nextSync()).status).toBe('completed');
    expect(await other()).toEqual(key('KEY-3'));
    expect((await syncRecord()).fields[keyField]).toEqual(key('KEY-1'));

    // Nothing is edited in Notion again.
    await setLocked(recordId, false);
    const caughtUp = await nextSync();
    expect((await syncRecord()).fields[keyField]).toEqual(key('KEY-3'));
    expect(await entriesOf(caughtUp.id, 'difference')).toHaveLength(0);
    expect((await syncTargets.loadSyncTarget(databaseId)).cursor).not.toEqual(
      cursor
    );
  } finally {
    await db.deleteFrom('nodes').where('id', '=', otherId).execute();
  }
});

it('writes nothing into a row that is locked while it is synced', async () => {
  await syncedFixture();
  editInNotion('KEY-2');
  // The row was read as unlocked, and its write is about to begin.
  beforeRowReturn = async () => {
    beforeRowReturn = null;
    await setLocked(recordId, true);
  };
  const run = await nextSync();
  expect(run.status).toBe('completed');
  expect((await syncRecord()).fields[keyField]).toEqual(key('KEY-1'));
  expect(
    (await entriesOf(run.id, 'difference')).map((x) => x.data.code)
  ).toEqual(['sync-destination-locked']);
  expect(await entriesOf(run.id, 'operation')).toHaveLength(0);

  // What was about to be written does not hold back a later value.
  editInNotion('KEY-3');
  await nextSync();
  expect((await syncRecord()).fields[keyField]).toEqual(key('KEY-1'));
  await setLocked(recordId, false);
  const caughtUp = await nextSync();
  expect((await syncRecord()).fields[keyField]).toEqual(key('KEY-3'));
  expect(await entriesOf(caughtUp.id, 'difference')).toHaveLength(0);
});

it('does not report a locked row that Notion has no change for', async () => {
  await syncedFixture();
  const cursor = (await syncTargets.loadSyncTarget(databaseId)).cursor;
  await setLocked(recordId, true);
  edited = new Date().toISOString();
  const run = await nextSync();
  expect(run.status).toBe('completed');
  expect(await entriesOf(run.id, 'difference')).toHaveLength(0);
  expect((await syncTargets.loadSyncTarget(databaseId)).cursor).not.toEqual(
    cursor
  );
});

it('still pauses the whole sync when the database is locked', async () => {
  await syncedFixture();
  editInNotion('KEY-2');
  await setLocked(databaseId, true);
  try {
    const started = await app.inject({
      method: 'POST',
      url: base + '/sync/' + databaseId + '/run',
      payload: { dryRun: false },
    });
    expect(started.statusCode).not.toBe(200);
    const id = await syncTargets.requestSync(databaseId, actorId);
    await sync.executeNotionSync(id!);
    expect((await migration.loadRun(id!)).status).toBe('paused');
    expect((await syncRecord()).fields[keyField]).toEqual(key('KEY-1'));
  } finally {
    await setLocked(databaseId, false);
  }
});

it('coalesces manual and automatic requests, respects workspace stop and validates interval bounds', async () => {
  await syncedFixture();
  const policy = await app.inject({
    method: 'PATCH',
    url: base + '/sync/' + databaseId,
    payload: { policy: 'inherit' },
  });
  expect(policy.statusCode).toBe(200);
  const id = await syncTargets.requestSync(databaseId);
  expect(id).toBeTruthy();
  expect(await syncTargets.requestSync(databaseId, actorId)).toBe(id);
  await sync.executeNotionSync(id!);
  const invalid = await app.inject({
    method: 'PUT',
    url: base + '/sync/settings',
    payload: { enabled: true, intervalSeconds: 1 },
  });
  expect(invalid.statusCode).toBe(400);
  role = 'collaborator';
  expect(
    (
      await app.inject({
        method: 'PUT',
        url: base + '/sync/settings',
        payload: { enabled: false, intervalSeconds: 60 },
      })
    ).statusCode
  ).toBe(403);
  role = 'owner';
  expect(
    (
      await app.inject({
        method: 'PUT',
        url: base + '/sync/settings',
        payload: { enabled: false, intervalSeconds: 600 },
      })
    ).statusCode
  ).toBe(200);
  expect(await syncTargets.requestSync(databaseId)).toBeNull();
  expect((await nextSync()).status).toBe('completed');
});

it('pauses on source failure and resumes the same run without exposing the upstream response', async () => {
  await syncedFixture();
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  sourceOffline = true;
  const failed = await nextSync();
  expect(failed.status).toBe('paused');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
  expect(failed.error).not.toContain('fixture-token');
  sourceOffline = false;
  const resumed = await nextSync();
  expect(resumed.id).toBe(failed.id);
  expect(resumed.status).toBe('completed');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-2',
  });
});

it('holds an incomplete large query even when has_more is false, with no writes or cursor advance', async () => {
  await syncedFixture();
  const cursor = (await syncTargets.loadSyncTarget(databaseId)).cursor;
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  queryIncomplete = true;
  const failed = await nextSync();
  expect(failed.status).toBe('paused');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
  expect((await syncTargets.loadSyncTarget(databaseId)).cursor).toBe(cursor);
  expect(
    (
      await migration
        .migrationEntries(failed.id)
        .select('data')
        .where('kind', '=', 'difference')
        .execute()
    ).some((x) => x.data.code === 'sync-source-incomplete')
  ).toBe(true);
});

it('rechecks a stopped connection and destination ACL before updating any row', async () => {
  await syncedFixture();
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  stopConnectionOnQuery = true;
  const stopped = await nextSync();
  expect(stopped.status).toBe('paused');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
  stopConnectionOnQuery = false;
  await db
    .updateTable('notion_connections')
    .set({ enabled: true })
    .where('id', '=', connectionId)
    .execute();
  revokeOnRowRead = true;
  const revoked = await nextSync();
  expect(revoked.status).toBe('paused');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
  revokeOnRowRead = false;
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: rootId,
    updater: (r) =>
      r.type === 'space'
        ? { ...r, collaborators: { [actorId]: 'editor' } }
        : null,
  });
});

it('reconciles a saved row after the write response was lost and keeps deterministic node IDs', async () => {
  await syncedFixture();
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  const original = syncWrite.applySyncRecord;
  const spy = vi
    .spyOn(syncWrite, 'applySyncRecord')
    .mockImplementationOnce(async (...args) => {
      await original(...args);
      throw Error('Simulated lost acknowledgement');
    });
  const first = await nextSync();
  spy.mockRestore();
  expect(first.status).toBe('paused');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-2',
  });
  const retry = await nextSync();
  expect(retry.id).toBe(first.id);
  expect(retry.status).toBe('completed');
  expect(
    (
      await migration
        .migrationEntries(retry.id)
        .selectAll()
        .where('kind', '=', 'operation')
        .execute()
    ).map((x) => x.state)
  ).toEqual(['confirmed']);
  expect(
    await db
      .selectFrom('nodes')
      .select('id')
      .where('parent_id', '=', databaseId)
      .where('type', '=', 'record')
      .execute()
  ).toEqual([{ id: recordId }]);
});

it('keeps resumed adoption read-only and refuses incomplete initial evidence', async () => {
  await syncedFixture();
  // A partially captured initial run must remain a capture even when some row
  // states already exist. Later source edits cannot turn it into an apply.
  await db
    .updateTable('notion_sync_targets')
    .set({ baseline_complete: false, cursor: null })
    .where('database_id', '=', databaseId)
    .execute();
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  const resumed = await nextSync();
  expect(resumed.phase).toBe('sync');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
  await db
    .updateTable('notion_sync_targets')
    .set({ baseline_complete: false, cursor: null })
    .where('database_id', '=', databaseId)
    .execute();
  await db
    .updateTable('notion_sync_rows')
    .set({ data: null })
    .where('database_id', '=', databaseId)
    .execute();
  hideRichText = true;
  await nextSync();
  expect((await syncTargets.loadSyncTarget(databaseId)).baseline_complete).toBe(
    false
  );
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
  hideRichText = false;
  await nextSync();
  expect((await syncTargets.loadSyncTarget(databaseId)).baseline_complete).toBe(
    true
  );
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
});

it('reports new source rows without silently creating or duplicating destination rows', async () => {
  await syncedFixture();
  edited = new Date().toISOString();
  duplicate = true;
  const run = await nextSync();
  expect(
    (
      await migration
        .migrationEntries(run.id)
        .select('data')
        .where('kind', '=', 'difference')
        .execute()
    ).some((x) => x.data.code === 'sync-new-row-not-supported')
  ).toBe(true);
  expect(
    await db
      .selectFrom('nodes')
      .select('id')
      .where('parent_id', '=', databaseId)
      .where('type', '=', 'record')
      .execute()
  ).toEqual([{ id: recordId }]);
});

it('can delete a completed report independently of live sync baselines and remove the setup without deleting content', async () => {
  await syncedFixture();
  const first = await nextSync();
  const removeReport = await app.inject({
    method: 'DELETE',
    url: base + '/runs/' + first.id,
    payload: { confirm: true },
  });
  expect(removeReport.statusCode, removeReport.body).toBe(200);
  expect(
    (await syncTargets.loadSyncTarget(databaseId)).active_run_id
  ).toBeNull();
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  expect((await nextSync()).status).toBe('completed');
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-2',
  });
  const removeSetup = await app.inject({
    method: 'DELETE',
    url: base + '/sync/' + databaseId,
    payload: { confirm: true },
  });
  expect(removeSetup.statusCode, removeSetup.body).toBe(200);
  expect(
    await db
      .selectFrom('notion_sync_rows')
      .selectAll()
      .where('database_id', '=', databaseId)
      .execute()
  ).toHaveLength(0);
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-2',
  });
});

it('never rolls a row back when a source response predates its saved baseline', async () => {
  await syncedFixture();
  keyValue = 'Version 2';
  edited = new Date(Date.now() - 100).toISOString();
  await nextSync();
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'Version 2',
  });
  keyValue = 'KEY-1';
  edited = new Date(Date.now() - 1000).toISOString();
  const stale = await nextSync();
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'Version 2',
  });
  expect(
    (
      await migration
        .migrationEntries(stale.id)
        .select('data')
        .where('kind', '=', 'difference')
        .execute()
    ).some((x) => x.data.code === 'sync-source-older-than-baseline')
  ).toBe(true);
});

it('reports unsupported properties without blocking the supported field window', async () => {
  extraFormula = true;
  await syncedFixture();
  const before = (await syncTargets.loadSyncTarget(databaseId)).cursor;
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  const run = await nextSync();
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-2',
  });
  expect((await syncTargets.loadSyncTarget(databaseId)).cursor).not.toBe(
    before
  );
  expect(
    (
      await migration
        .migrationEntries(run.id)
        .select('data')
        .where('kind', '=', 'difference')
        .execute()
    ).some(
      (x) =>
        x.data.code === 'sync-field-not-supported' &&
        x.data.setting === 'computed'
    )
  ).toBe(true);
});

it('joins the active run even while its worker holds the lease and keeps preview mode distinct', async () => {
  await syncedFixture();
  const id = await syncTargets.requestSync(databaseId, actorId);
  mocks.busyMigrationLock = true;
  expect(await syncTargets.requestSync(databaseId, actorId)).toBe(id);
  await expect(
    syncTargets.requestSync(databaseId, actorId, true)
  ).rejects.toThrow('different sync mode');
  mocks.busyMigrationLock = false;
  await sync.executeNotionSync(id!);
  const previewId = await syncTargets.requestSync(databaseId, actorId, true);
  await expect(
    syncTargets.requestSync(databaseId, actorId, false)
  ).rejects.toThrow('different sync mode');
  await sync.executeNotionSync(previewId!);
  expect((await migration.loadRun(previewId!)).config.dryRun).toBe(true);
});

it('stops a background actor whose account was deactivated while workspace membership remains active', async () => {
  await syncedFixture();
  keyValue = 'KEY-2';
  edited = new Date().toISOString();
  await db
    .updateTable('accounts')
    .set({ status: AccountStatus.Pending })
    .where('id', '=', 'synthetic-account')
    .execute();
  api.mockClear();
  const paused = await nextSync();
  expect(paused.status).toBe('paused');
  expect(api).not.toHaveBeenCalled();
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-1',
  });
  await db
    .updateTable('accounts')
    .set({ status: AccountStatus.Active })
    .where('id', '=', 'synthetic-account')
    .execute();
  const resumed = await nextSync();
  expect(resumed.id).toBe(paused.id);
  expect((await syncRecord()).fields[keyField]).toEqual({
    type: 'text',
    value: 'KEY-2',
  });
});

it('lets administrators inspect and remove orphaned baselines without deleting other content', async () => {
  await syncedFixture();
  role = 'collaborator';
  expect((await app.inject({ url: base + '/sync/targets' })).statusCode).toBe(
    403
  );
  const editorStorage = await app.inject({
    url: base + '/sync/' + databaseId + '/storage',
  });
  expect(editorStorage.json().storage.rows).toBe(1);
  expect(editorStorage.json().storage.bytes).toBeGreaterThan(0);
  expect(editorStorage.body).not.toContain('KEY-1');
  const original = await db
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', databaseId)
    .executeTakeFirstOrThrow();
  const paths = await db
    .selectFrom('node_paths')
    .selectAll()
    .where((eb) =>
      eb.or([
        eb('ancestor_id', '=', databaseId),
        eb('descendant_id', '=', databaseId),
      ])
    )
    .execute();
  try {
    await db.deleteFrom('nodes').where('id', '=', databaseId).execute();
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: base + '/sync/' + databaseId,
          payload: { confirm: true },
        })
      ).statusCode
    ).toBe(404);
    role = 'owner';
    const list = await app.inject({ url: base + '/sync/targets' });
    expect(
      list.json().targets.map((t: { databaseId: string }) => t.databaseId)
    ).toEqual([databaseId]);
    const inspect = await app.inject({
      url: base + '/sync/' + databaseId + '/storage',
    });
    expect(inspect.json().storage.rows).toBe(1);
    const count = (await db.selectFrom('nodes').select('id').execute()).length;
    const removed = await app.inject({
      method: 'DELETE',
      url: base + '/sync/' + databaseId,
      payload: { confirm: true },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(
      await db.selectFrom('notion_sync_rows').selectAll().execute()
    ).toHaveLength(0);
    expect((await db.selectFrom('nodes').select('id').execute()).length).toBe(
      count
    );
  } finally {
    await db
      .insertInto('nodes')
      .values({
        id: original.id,
        workspace_id: original.workspace_id,
        root_id: original.root_id,
        revision: original.revision,
        attributes: JSON.stringify(original.attributes),
        created_at: original.created_at,
        created_by: original.created_by,
        updated_at: original.updated_at,
        updated_by: original.updated_by,
      })
      .execute();
    await db
      .insertInto('node_paths')
      .values(paths)
      .onConflict((c) =>
        c.columns(['ancestor_id', 'descendant_id']).doNothing()
      )
      .execute();
  }
});

async function preview(approximateViews: string[] = []) {
  const response = await app.inject({
    method: 'POST',
    url: base + '/preview',
    payload: {
      databaseId,
      connectionId,
      dataSourceId: sourceId,
      approximateViews,
      matchFields: { [keyField]: 'key' },
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  const id = response.json().run.id as string;
  await migration.executeNotionMigration(id);
  return await migration.loadRun(id);
}

it('encrypts workspace-bound credentials and never returns the token; only administrators register them', async () => {
  const token = 'synthetic-notion-token';
  const response = await app.inject({
    method: 'POST',
    url: base + '/connections',
    payload: { name: 'Company test', token },
  });
  expect(response.statusCode, response.body).toBe(200);
  const stored = await db
    .selectFrom('notion_connections')
    .selectAll()
    .where('id', '=', response.json().id)
    .executeTakeFirstOrThrow();
  expect(stored.secret).not.toContain(token);
  expect(decryptNotionToken(stored.secret, mocks.key, workspaceId)).toBe(token);
  expect(() =>
    decryptNotionToken(stored.secret, mocks.key, 'different-workspace')
  ).toThrow();
  expect(
    encryptNotionToken(token, randomBytes(32).toString('base64'), workspaceId)
  ).not.toContain(token);
  const listed = await app.inject({
    method: 'GET',
    url: base + '/connections',
  });
  expect(listed.body).not.toContain(token);
  expect(listed.body).not.toContain(stored.secret);
  role = 'collaborator';
  api.mockClear();
  expect(
    (
      await app.inject({
        method: 'POST',
        url: base + '/connections',
        payload: { name: 'Forbidden', token },
      })
    ).statusCode
  ).toBe(403);
  expect(api).not.toHaveBeenCalled();
});

it('previews and applies as a non-admin editor, preserving original columns and converging after a lost write reply', async () => {
  role = 'collaborator';
  const before = (await nodes.fetchNode(databaseId))!.attributes;
  const run = await preview();
  expect(run.status, run.error ?? '').toBe('ready');
  expect((await nodes.fetchNode(databaseId))!.attributes).toEqual(before);
  const entries = await migration
    .migrationEntries(run.id)
    .selectAll()
    .execute();
  expect(entries.filter((entry) => entry.kind === 'binding')).toHaveLength(1);
  expect(JSON.stringify(entries)).not.toContain('member@example.test');
  const original = nodes.updateNode;
  const spy = vi
    .spyOn(nodes, 'updateNode')
    .mockImplementation(async (input) => {
      const result = await original(input);
      if (!loseWriteReply) {
        loseWriteReply = true;
        throw new Error('synthetic lost reply');
      }
      return result;
    });
  let response = await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  expect(response.statusCode).toBe(200);
  await migration.executeNotionMigration(run.id);
  expect((await migration.loadRun(run.id)).status).toBe('paused');
  spy.mockRestore();
  response = await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  expect(response.statusCode).toBe(200);
  await migration.executeNotionMigration(run.id);
  expect((await migration.loadRun(run.id)).status).toBe('completed');
  const record = (await nodes.fetchNode(recordId))!.attributes;
  expect(record.type).toBe('record');
  if (record.type !== 'record') throw new Error('Wrong type');
  expect(record.fields[keyField]).toEqual({ type: 'text', value: 'KEY-1' });
  expect(record.fields[ownerField]).toEqual({
    type: 'text',
    value: 'original text',
  });
  expect(Object.values(record.fields)).toContainEqual({
    type: 'string_array',
    value: [memberId],
  });
  const views = await db
    .selectFrom('nodes')
    .selectAll()
    .where('type', '=', 'database_view')
    .where('parent_id', '=', databaseId)
    .execute();
  expect(views).toHaveLength(1);
  expect(views[0]!.attributes.type).toBe('database_view');
  await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  await migration.executeNotionMigration(run.id);
  expect(
    await db
      .selectFrom('nodes')
      .select('id')
      .where('type', '=', 'database_view')
      .execute()
  ).toHaveLength(1);
  const report = await app.inject({
    method: 'GET',
    url: `${base}/runs/${run.id}/report`,
  });
  expect(report.json()).toMatchObject({
    schemaVersion: 1,
    runner: 'browser',
    phase: 'enrich',
    status: 'verified',
  });
});

it('leaves duplicate matches and unresolved People in the difference report', async () => {
  duplicate = true;
  memberEmail = 'unknown@example.test';
  const run = await preview();
  expect(run.status, run.error ?? '').toBe('ready');
  const differences = await migration
    .migrationEntries(run.id)
    .select('data')
    .where('kind', '=', 'difference')
    .execute();
  expect(differences.map((entry) => entry.data.code)).toContain(
    'row-match-ambiguous'
  );
  expect(differences.map((entry) => entry.data.code)).toContain(
    'people-unresolved'
  );
  expect(
    await migration
      .migrationEntries(run.id)
      .select('key')
      .where('kind', '=', 'binding')
      .execute()
  ).toHaveLength(0);
  expect(JSON.stringify(differences)).not.toContain('unknown@example.test');
});

it('rejects changed plans, source drift, revoked editing, and explicitly deleted run replay', async () => {
  const run = await preview();
  expect(run.status).toBe('ready');
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `${base}/runs/${run.id}/apply`,
        payload: { planHash: '0'.repeat(64) },
      })
    ).statusCode
  ).toBe(409);
  await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  edited = '2026-12-16T00:00:00.000Z';
  await migration.executeNotionMigration(run.id);
  // Field operations may already be unchanged, but row source changes stop further writes.
  expect((await migration.loadRun(run.id)).status).toBe('paused');
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: rootId,
    updater: (current) =>
      current.type === 'space'
        ? { ...current, collaborators: { [actorId]: 'viewer' } }
        : null,
  });
  api.mockClear();
  expect(
    (
      await app.inject({
        method: 'POST',
        url: base + '/source',
        payload: { databaseId, connectionId, source: sourceDb },
      })
    ).statusCode
  ).toBe(404);
  expect(api).not.toHaveBeenCalled();
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: rootId,
    updater: (current) =>
      current.type === 'space'
        ? { ...current, collaborators: { [actorId]: 'editor' } }
        : null,
  });
  const id = generateId(IdType.Job);
  const payload = {
    databaseId,
    runId: id,
    entries: [
      {
        key: 'row',
        kind: 'record',
        sourceId: sourceRow,
        destinationId: recordId,
        sourcePath: 'synthetic.html',
      },
    ],
  };
  expect(
    (await app.inject({ method: 'POST', url: base + '/zip-records', payload }))
      .statusCode
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: 'DELETE',
        url: `${base}/runs/${id}`,
        payload: { confirm: true },
      })
    ).statusCode
  ).toBe(200);
  expect(
    (await app.inject({ method: 'POST', url: base + '/zip-records', payload }))
      .statusCode
  ).toBe(410);
  expect(await nodes.fetchNode(recordId)).not.toBeNull();
  expect(matchKey(['', ''])).toBeNull();
  expect(matchKey(['x', null])).toBeNull();
});

it('uses saved ZIP IDs when comparison values have changed and retains old records until explicit deletion', async () => {
  const id = generateId(IdType.Job);
  const response = await app.inject({
    method: 'POST',
    url: base + '/zip-records',
    payload: {
      databaseId,
      runId: id,
      entries: [
        {
          key: 'row',
          kind: 'record',
          sourceId: sourceRow,
          destinationId: recordId,
          sourcePath: 'fixture.html',
        },
      ],
    },
  });
  expect(response.statusCode).toBe(200);
  await pg.query(
    'UPDATE notion_migration_runs SET created_at=$1, updated_at=$1 WHERE id=$2',
    [new Date('2000-01-01T00:00:00Z'), id]
  );
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: recordId,
    updater: (current) =>
      current.type === 'record'
        ? {
            ...current,
            fields: {
              ...current.fields,
              [keyField]: { type: 'text', value: 'changed after import' },
            },
          }
        : null,
  });
  const run = await preview();
  const binding = await migration
    .migrationEntries(run.id)
    .selectAll()
    .where('kind', '=', 'binding')
    .executeTakeFirstOrThrow();
  expect(binding.destination_id).toBe(recordId);
  expect(binding.data.evidence).toBe('saved-notion-id');
  const list = await app.inject({
    method: 'GET',
    url: `${base}/runs?databaseId=${databaseId}`,
  });
  expect(
    list.json().runs.some((entry: { id: string }) => entry.id === id)
  ).toBe(true);
});

it('stops before writes when a connection is disabled and checks permission again after source IO', async () => {
  const run = await preview();
  const initial = (await nodes.fetchNode(databaseId))!.attributes;
  await db
    .updateTable('notion_connections')
    .set({ enabled: false })
    .where('id', '=', connectionId)
    .execute();
  await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  api.mockClear();
  await migration.executeNotionMigration(run.id);
  expect((await migration.loadRun(run.id)).status).toBe('paused');
  expect(api).not.toHaveBeenCalled();
  expect((await nodes.fetchNode(databaseId))!.attributes).toEqual(initial);
  await db
    .updateTable('notion_connections')
    .set({ enabled: true })
    .where('id', '=', connectionId)
    .execute();
  revokeOnRowRead = true;
  await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  await migration.executeNotionMigration(run.id);
  expect((await migration.loadRun(run.id)).status).toBe('paused');
  const record = (await nodes.fetchNode(recordId))!.attributes;
  if (record.type !== 'record') throw new Error('Wrong type');
  expect(
    Object.values(record.fields).some((field) => field.type === 'string_array')
  ).toBe(false);
  await nodes.updateNode({
    workspaceId,
    userId: actorId,
    nodeId: rootId,
    updater: (current) =>
      current.type === 'space'
        ? { ...current, collaborators: { [actorId]: 'editor' } }
        : null,
  });
});

it('paginates saved differences and exports every difference in the common report format', async () => {
  const run = await preview();
  for (let i = 0; i < 101; i++)
    await migration.addDifference(run.id, {
      code: 'synthetic-difference',
      source: { id: String(i) },
    });
  const first = await app.inject({
    method: 'GET',
    url: `${base}/runs/${run.id}?kind=difference`,
  });
  expect(first.json().entries).toHaveLength(100);
  const next = await app.inject({
    method: 'GET',
    url: `${base}/runs/${run.id}?kind=difference&after=${encodeURIComponent(first.json().nextCursor)}`,
  });
  expect(next.json().entries).toHaveLength(1);
  const report = await app.inject({
    method: 'GET',
    url: `${base}/runs/${run.id}/report`,
  });
  expect(report.json().differenceCounts['synthetic-difference']).toBe(101);
  expect(report.json().differences).toHaveLength(101);
});

it('lets administrators inspect and delete records after the destination is removed, without touching imported content', async () => {
  const run = await preview();
  await pg.query(
    'UPDATE notion_migration_runs SET database_id=$1 WHERE id=$2',
    [generateId(IdType.Database), run.id]
  );
  role = 'collaborator';
  expect(
    (await app.inject({ method: 'GET', url: `${base}/runs/${run.id}` }))
      .statusCode
  ).toBe(404);
  role = 'owner';
  expect(
    (await app.inject({ method: 'GET', url: `${base}/runs/${run.id}` }))
      .statusCode
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: 'DELETE',
        url: `${base}/runs/${run.id}`,
        payload: { confirm: true },
      })
    ).statusCode
  ).toBe(200);
  expect(await nodes.fetchNode(recordId)).not.toBeNull();
});

it('rejects multiple source IDs claiming the same destination through saved ZIP mappings', async () => {
  duplicate = true;
  const response = await app.inject({
    method: 'POST',
    url: base + '/zip-records',
    payload: {
      databaseId,
      entries: [sourceRow, 'f'.repeat(32)].map((id) => ({
        key: id,
        kind: 'record',
        sourceId: id,
        destinationId: recordId,
        sourcePath: id + '.html',
      })),
    },
  });
  expect(response.statusCode).toBe(200);
  const run = await preview();
  expect(
    await migration
      .migrationEntries(run.id)
      .select('key')
      .where('kind', '=', 'binding')
      .execute()
  ).toHaveLength(0);
  const differences = await migration
    .migrationEntries(run.id)
    .select('data')
    .where('kind', '=', 'difference')
    .execute();
  expect(
    differences.filter((entry) => entry.data.code === 'row-match-ambiguous')
  ).toHaveLength(2);
});

it('imports a view whose condition could not be converted, and reports what it lost', async () => {
  // The condition names a property this import has no field for. Dropping it
  // widens the view: it shows records Notion hid, and hides none that Notion
  // showed. The view keeps its name and its grouping, which is closer to the
  // Notion workspace than having no saved view at all.
  unsupportedFilter = true;
  const run = await preview();
  expect(
    await migration
      .migrationEntries(run.id)
      .select('key')
      .where('kind', '=', 'operation')
      .where('source_id', '=', sourceView)
      .execute()
  ).toHaveLength(1);
  const differences = await migration
    .migrationEntries(run.id)
    .select('data')
    .where('kind', '=', 'difference')
    .where('source_id', '=', sourceView)
    .execute();
  // The condition is gone from the view but not from the report.
  expect(
    differences.filter((entry) => entry.data.code === 'view-filter')
  ).not.toHaveLength(0);
  expect(differences.every((entry) => entry.data.approximate === true)).toBe(
    true
  );
});

it('stops a stale worker after lock loss, then resumes using the same operation IDs', async () => {
  const run = await preview();
  await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  loseLeaseOnRowRead = true;
  await migration.executeNotionMigration(run.id);
  expect((await migration.loadRun(run.id)).status).toBe('running');
  expect(mocks.addJob.mock.calls.at(-1)?.[0]).toEqual({
    type: 'notion.migration',
    runId: run.id,
  });
  const record = (await nodes.fetchNode(recordId))!.attributes;
  if (record.type !== 'record') throw new Error('Wrong type');
  expect(
    Object.values(record.fields).some((field) => field.type === 'string_array')
  ).toBe(false);
  mocks.lostLease = false;
  loseLeaseOnRowRead = false;
  await app.inject({ method: 'POST', url: `${base}/runs/${run.id}/pause` });
  await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  await migration.executeNotionMigration(run.id);
  expect((await migration.loadRun(run.id)).status).toBe('completed');
  expect(
    await db
      .selectFrom('nodes')
      .select('id')
      .where('type', '=', 'database_view')
      .execute()
  ).toHaveLength(1);
});
