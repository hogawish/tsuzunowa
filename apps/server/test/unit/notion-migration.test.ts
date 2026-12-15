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
  WorkspaceStatus,
  type WorkspaceRole,
} from '@colanode/core';
import { createNodesTable } from '@colanode/server/data/migrations/00005-create-nodes-table';
import { createNodeUpdatesTable } from '@colanode/server/data/migrations/00006-create-node-updates-table';
import { createNodePathsTable } from '@colanode/server/data/migrations/00010-create-node-paths-table';
import { createNotionMigrations } from '@colanode/server/data/migrations/00045-create-notion-migrations';
import type { WorkspaceContext } from '@colanode/server/types/api';

import { db, pg } from '../helpers/notion-database';

const mocks = vi.hoisted(() => ({
  key: Buffer.alloc(32, 3).toString('base64'),
  addJob: vi.fn(),
  publish: vi.fn(),
  lostLease: false,
}));
vi.mock('@colanode/server/data/database', async () => ({
  database: (await import('../helpers/notion-database')).db,
  withMigrationLock: async (
    _key: string,
    work: (assertLease: () => Promise<void>) => Promise<unknown>
  ) => ({
    result: await work(async () => {
      if (mocks.lostLease) throw new Error('migration-lock-lost');
    }),
  }),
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
  eventBus: { publish: mocks.publish },
}));
vi.mock('@colanode/server/lib/groups', () => ({
  getUserSpaceGroupRoles: async () => ({}),
  strongestRole: (a: string | null, b: string | null) => a ?? b,
}));

const { notionMigrationRoutes } =
  await import('@colanode/server/api/client/routes/workspaces/notion-migrations');
const migration = await import('@colanode/server/lib/notion-migrations');
const nodes = await import('@colanode/server/lib/nodes');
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
  sourceView = 'd'.repeat(32);
let role: WorkspaceRole = 'owner';
let memberEmail = 'member@example.test';
let edited = '2026-12-15T00:00:00.000Z';
let duplicate = false;
let loseWriteReply = false;
let revokeOnRowRead = false;
let loseLeaseOnRowRead = false;
let unsupportedFilter = false;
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
  properties: propertyDefinitions,
});
const row = (id = sourceRow) => ({
  object: 'page',
  id,
  last_edited_time: edited,
  parent: { data_source_id: sourceId },
  properties: {
    Key: { id: 'key', type: 'rich_text', rich_text: [{ plain_text: 'KEY-1' }] },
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
  let result: Record<string, unknown>;
  if (path === '/v1/users/me') result = { id: 'bot', type: 'bot' };
  else if (path === '/v1/databases/' + sourceDb)
    result = {
      object: 'database',
      data_sources: [{ id: sourceId, name: 'Test source' }],
    };
  else if (path === '/v1/data_sources/' + sourceId) result = sourceDatabase();
  else if (path === '/v1/data_sources/' + sourceId + '/query')
    result = {
      results: duplicate ? [row(), row('f'.repeat(32))] : [row()],
      has_more: false,
    };
  else if (path === '/v1/views')
    result = { results: [{ id: sourceView }], has_more: false };
  else if (path === '/v1/views/' + sourceView) result = view();
  else if (path === '/v1/pages/' + sourceRow) {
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
  } else return new Response('{}', { status: 404 });
  return new Response(JSON.stringify({ ...result, request_id: randomUUID() }), {
    headers: { 'content-type': 'application/json' },
  });
});

beforeAll(async () => {
  await pg.exec(`CREATE TABLE workspaces(id varchar(30) PRIMARY KEY, status integer, kind text);
    CREATE TABLE users(id varchar(30) PRIMARY KEY, workspace_id varchar(30), account_id text, email text, status integer, role text);
    CREATE TABLE collaborations(collaborator_id text, node_id text, workspace_id text, role text, group_role text, created_at timestamptz, created_by text, updated_at timestamptz, updated_by text, deleted_at timestamptz, deleted_by text, PRIMARY KEY(collaborator_id,node_id));`);
  await createNodesTable.up!(db);
  await createNodeUpdatesTable.up!(db);
  await createNodePathsTable.up!(db);
  await createNotionMigrations.up!(db);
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
  await db
    .updateTable('notion_migration_runs')
    .set({ status: 'running' })
    .where('id', '=', id)
    .execute();
  await migration.captureNotionMigration(await migration.loadRun(id));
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

it('skips unsupported view settings unless that view is explicitly selected in a new preview', async () => {
  unsupportedFilter = true;
  const exact = await preview();
  expect(
    await migration
      .migrationEntries(exact.id)
      .select('key')
      .where('kind', '=', 'operation')
      .where('source_id', '=', sourceView)
      .execute()
  ).toHaveLength(0);
  const approximate = await preview([sourceView]);
  expect(
    await migration
      .migrationEntries(approximate.id)
      .select('key')
      .where('kind', '=', 'operation')
      .where('source_id', '=', sourceView)
      .execute()
  ).toHaveLength(1);
  expect(
    await migration
      .migrationEntries(approximate.id)
      .select('key')
      .where('kind', '=', 'difference')
      .where('source_id', '=', sourceView)
      .execute()
  ).not.toHaveLength(0);
});

it('stops a stale worker after lock loss, then resumes using the same operation IDs', async () => {
  const run = await preview();
  await app.inject({
    method: 'POST',
    url: `${base}/runs/${run.id}/apply`,
    payload: { planHash: run.plan_hash },
  });
  loseLeaseOnRowRead = true;
  await expect(migration.executeNotionMigration(run.id)).rejects.toThrow(
    'migration-lock-lost'
  );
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
