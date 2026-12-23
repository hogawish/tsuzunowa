import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  generateId,
  generateFractionalIndex,
  IdType,
  type FieldAttributes,
  type NodeAttributes,
} from '@colanode/core';
import { createNodesTable } from '@colanode/server/data/migrations/00005-create-nodes-table';
import { createNodeUpdatesTable } from '@colanode/server/data/migrations/00006-create-node-updates-table';
import { createNodePathsTable } from '@colanode/server/data/migrations/00010-create-node-paths-table';
import { createNodesParentIndex } from '@colanode/server/data/migrations/00047-create-nodes-parent-index';
import { createServerAppearance } from '@colanode/server/data/migrations/00055-create-server-appearance';
import { indexSourceBindings } from '@colanode/server/data/migrations/00056-index-source-bindings';
import { indexRecordDatabaseMismatches } from '@colanode/server/data/migrations/00057-index-record-database-mismatches';
import type { WorkspaceContext } from '@colanode/server/types/api';

import { db, pg } from '../helpers/notion-sync-database';

vi.mock('@colanode/server/data/database', async () => ({
  database: (await import('../helpers/notion-sync-database')).db,
}));
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: { quit: async () => {} },
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: { chat: { enabled: true } },
}));
vi.mock('@colanode/server/lib/storage', () => ({ storage: {} }));
vi.mock('@colanode/server/services/job-service', () => ({
  jobService: { addJob: vi.fn() },
}));
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));
vi.mock('@colanode/server/lib/event-bus', () => ({
  eventBus: { publish: vi.fn(), subscribe: vi.fn() },
}));
vi.mock('@colanode/server/lib/groups', () => ({
  getUserSpaceGroupRoles: async () => ({}),
  strongestRole: (a: string | null, b: string | null) => a ?? b,
}));
const nodes = await import('@colanode/server/lib/nodes');
const { notionEnrichmentRoutes } =
  await import('@colanode/server/api/client/routes/workspaces/notion-enrichment');
const workspaceId = generateId(IdType.Workspace),
  userId = generateId(IdType.User),
  rootId = generateId(IdType.Space);
let currentWorkspace = workspaceId;
const app = Fastify();
app.setSerializerCompiler(serializerCompiler);
app.setValidatorCompiler(validatorCompiler);
app.decorateRequest('workspace');
app.decorateRequest('account');
app.addHook('onRequest', async (request) => {
  request.workspace = {
    id: currentWorkspace,
    status: 1,
    user: { id: userId, accountId: 'account', role: 'owner' },
  } as WorkspaceContext;
  request.account = { id: 'account', deviceId: 'device' };
});
app.register(notionEnrichmentRoutes, {
  prefix: '/:workspaceId/notion-enrichment',
});
beforeAll(async () => {
  await pg.exec(`CREATE TABLE accounts(id text PRIMARY KEY,status int);
    CREATE TABLE workspaces(id varchar(30) PRIMARY KEY,status int,kind text);
    CREATE TABLE users(id varchar(30) PRIMARY KEY,workspace_id text,account_id text,status int,role text);
    CREATE TABLE devices(id text PRIMARY KEY,account_id text);
    CREATE TABLE collaborations(collaborator_id text,node_id text,workspace_id text,role text,group_role text,created_at timestamptz,created_by text,updated_at timestamptz,updated_by text,deleted_at timestamptz,deleted_by text,PRIMARY KEY(collaborator_id,node_id));
    INSERT INTO accounts VALUES('account',1); INSERT INTO devices VALUES('device','account');`);
  await createNodesTable.up!(db);
  await createNodeUpdatesTable.up!(db);
  await createNodePathsTable.up!(db);
  await createNodesParentIndex.up!(db);
  await createServerAppearance.up!(db);
  await pg.exec(
    'CREATE TABLE notion_migration_entries(run_id text,source_id text,destination_id text,kind text,state text)'
  );
  await indexSourceBindings.up!(db);
  await db
    .insertInto('workspaces')
    .values({ id: workspaceId, status: 1, kind: 'personal' } as never)
    .execute();
  await db
    .insertInto('users')
    .values({
      id: userId,
      workspace_id: workspaceId,
      account_id: 'account',
      status: 1,
      role: 'collaborator',
    } as never)
    .execute();
  expect(
    await nodes.createNode({
      nodeId: rootId,
      rootId,
      workspaceId,
      userId,
      attributes: {
        type: 'space',
        name: 'Synthetic',
        visibility: 'private',
        collaborators: { [userId]: 'editor' },
      },
    })
  ).toBe(true);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await db.destroy();
});
async function fixture(
  withValue: boolean | 'blank' | 'space' = false,
  name = 'Stage'
) {
  const stage: FieldAttributes = {
    id: generateId(IdType.Field),
    name,
    type: 'text',
    index: 'a0',
  };
  const databaseId = generateId(IdType.Database),
    recordId = generateId(IdType.Record);
  const create = async (nodeId: string, attributes: NodeAttributes) =>
    expect(
      await nodes.createNode({
        nodeId,
        rootId,
        workspaceId,
        userId,
        attributes,
      })
    ).toBe(true);
  await create(databaseId, {
    type: 'database',
    name: 'Imported',
    parentId: rootId,
    fields: { [stage.id]: stage },
  });
  await create(recordId, {
    type: 'record',
    name: 'Original row',
    parentId: databaseId,
    databaseId,
    // The import writes a text value into every column of every row: a column
    // the export left blank gets an empty string, not a missing key.
    fields:
      withValue === true
        ? { [stage.id]: { type: 'text' as const, value: 'keep text' } }
        : withValue === 'blank'
          ? { [stage.id]: { type: 'text' as const, value: '' } }
          : withValue === 'space'
            ? { [stage.id]: { type: 'text' as const, value: '  ' } }
            : {},
  });
  const field: FieldAttributes = {
    id: generateId(IdType.Field),
    name,
    index: generateFractionalIndex('a0', null),
    type: 'select',
    options: {
      option: { id: 'option', name: 'Done', index: 'a0', color: 'gray' },
    },
  };
  const base = `/${workspaceId}/notion-enrichment/${databaseId}`;
  const copy = async (payload?: object) => {
    const current = await db
      .selectFrom('nodes')
      .select('attributes')
      .where('id', '=', databaseId)
      .executeTakeFirstOrThrow();
    const attrs = current.attributes as Extract<
      NodeAttributes,
      { type: 'database' }
    >;
    return app.inject({
      method: 'PUT',
      url: base + '/fields/' + field.id + '/typed-copy',
      payload: {
        sourceName: name,
        ...(payload ?? { sourceField: attrs.fields[stage.id], field }),
      },
    });
  };
  const read = async (id = databaseId) =>
    (
      await db
        .selectFrom('nodes')
        .select('attributes')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).attributes as NodeAttributes;
  const update = (
    nodeId: string,
    updater: Parameters<typeof nodes.updateNode>[0]['updater']
  ) => nodes.updateNode({ nodeId, workspaceId, userId, updater });
  return {
    stage,
    field,
    databaseId,
    recordId,
    copy,
    read,
    update,
    create,
    base,
  };
}
it('adds one typed companion, keeps original fields/views/records, and permits delayed old-client text writes', async () => {
  const f = await fixture();
  const viewId = generateId(IdType.DatabaseView);
  await f.create(viewId, {
    type: 'database_view',
    parentId: f.databaseId,
    name: 'Existing',
    layout: 'table',
    index: 'a0',
    sorts: {
      sort: { id: 'sort', fieldId: f.stage.id, direction: 'asc', index: 'a0' },
    },
  });
  const originalView = await f.read(viewId);
  expect((await f.copy()).statusCode).toBe(204);
  const saved = await f.read();
  expect(saved.type).toBe('database');
  if (saved.type !== 'database') throw Error('missing database');
  expect(saved.fields).toEqual({
    [f.stage.id]: { ...f.stage, name: 'Stage(文字列変換)' },
    [f.field.id]: f.field,
  });
  expect(
    await f.update(f.recordId, (record) =>
      record.type === 'record'
        ? {
            ...record,
            fields: {
              ...record.fields,
              [f.stage.id]: { type: 'text', value: 'late offline text' },
            },
          }
        : null
    )
  ).toBe(true);
  expect((await f.copy()).statusCode).toBe(204);
  const record = await f.read(f.recordId);
  expect(record.type).toBe('record');
  if (record.type !== 'record') throw Error('missing record');
  expect(record.fields).toEqual({
    [f.stage.id]: { type: 'text', value: 'late offline text' },
  });
  expect(await f.read(viewId)).toEqual(originalView);
  expect(await f.read()).toEqual(saved);
});
it('keeps nonempty text, rejects orphan companion values and never exposes the old retype endpoint', async () => {
  const filled = await fixture(true);
  expect((await filled.copy()).statusCode).toBe(409);
  expect(
    (
      await app.inject({
        method: 'PUT',
        url: filled.base + '/fields/' + filled.stage.id + '/type',
        payload: filled.field,
      })
    ).statusCode
  ).toBe(404);
  const f = await fixture();
  await f.update(f.recordId, (record) =>
    record.type === 'record'
      ? {
          ...record,
          fields: { [f.field.id]: { type: 'text', value: 'orphan' } },
        }
      : null
  );
  expect((await f.copy()).statusCode).toBe(409);
  const saved = await f.read();
  expect(saved.type === 'database' && saved.fields[f.stage.id]).toEqual(
    f.stage
  );
});
it('reads the blank the import leaves behind as no value, but keeps whitespace', async () => {
  const blank = await fixture('blank');
  const usage = async (f: { base: string }) =>
    (await app.inject({ method: 'GET', url: f.base })).json().usedFields;
  expect(await usage(blank)).toEqual([]);
  expect((await blank.copy()).statusCode).toBe(204);
  const saved = await blank.read();
  expect(saved.type === 'database' && saved.fields).toEqual({
    [blank.stage.id]: { ...blank.stage, name: 'Stage(文字列変換)' },
    [blank.field.id]: blank.field,
  });
  // The original column and its value are left exactly as they were.
  const row = await blank.read(blank.recordId);
  expect(row.type === 'record' && row.fields).toEqual({
    [blank.stage.id]: { type: 'text', value: '' },
  });
  // The import does not trim text, so neither does this: spaces are a value.
  const space = await fixture('space');
  expect(await usage(space)).toEqual([space.stage.id]);
  expect((await space.copy()).statusCode).toBe(409);
  const kept = await space.read();
  expect(kept.type === 'database' && kept.fields).toEqual({
    [space.stage.id]: space.stage,
  });
  // The companion is a new column, so anything under it is still an orphan.
  const orphan = await fixture('blank');
  await orphan.update(orphan.recordId, (record) =>
    record.type === 'record'
      ? {
          ...record,
          fields: {
            ...record.fields,
            [orphan.field.id]: { type: 'text' as const, value: '' },
          },
        }
      : null
  );
  expect((await orphan.copy()).statusCode).toBe(409);
});
it('rejects changed source snapshots, IDs, names, ordering, computed types, and same-name companion collisions', async () => {
  const f = await fixture();
  const before = await f.read();
  for (const sourceField of [
    { ...f.stage, name: 'renamed' },
    { ...f.stage, index: 'a9' },
    { ...f.stage, id: generateId(IdType.Field) },
  ])
    expect((await f.copy({ sourceField, field: f.field })).statusCode).toBe(
      409
    );
  for (const field of [
    { ...f.field, id: f.stage.id },
    { ...f.field, name: 'renamed' },
    { ...f.field, index: 'a8' },
    { ...f.field, type: 'created_at' },
  ])
    expect((await f.copy({ sourceField: f.stage, field })).statusCode).toBe(
      409
    );
  expect(await f.read()).toEqual(before);
  await f.update(f.databaseId, (node) =>
    node.type === 'database'
      ? {
          ...node,
          fields: {
            ...node.fields,
            collision: { ...f.field, id: 'collision' },
          },
        }
      : null
  );
  expect((await f.copy()).statusCode).toBe(409);
});
it('never overwrites a companion edited after the first run', async () => {
  const f = await fixture();
  expect((await f.copy()).statusCode).toBe(204);
  await f.update(f.databaseId, (node) =>
    node.type === 'database'
      ? {
          ...node,
          fields: {
            ...node.fields,
            [f.field.id]: { ...f.field, name: 'Local edit' },
          },
        }
      : null
  );
  const before = await f.read();
  expect((await f.copy()).statusCode).toBe(409);
  expect(await f.read()).toEqual(before);
});
it('checks fresh account/member/node permissions rather than the stale request context, and rejects another workspace or database', async () => {
  const f = await fixture();
  await db
    .updateTable('users')
    .set({ status: 0 })
    .where('id', '=', userId)
    .execute();
  expect((await f.copy()).statusCode).toBe(403);
  await db
    .updateTable('users')
    .set({ status: 1 })
    .where('id', '=', userId)
    .execute();
  await f.update(rootId, (node) =>
    node.type === 'space'
      ? { ...node, collaborators: { [userId]: 'viewer' } }
      : null
  );
  expect((await f.copy()).statusCode).toBe(403);
  await f.update(rootId, (node) =>
    node.type === 'space'
      ? { ...node, collaborators: { [userId]: 'editor' } }
      : null
  );
  const other = await fixture();
  expect(
    (await other.copy({ sourceField: f.stage, field: other.field })).statusCode
  ).toBe(409);
  currentWorkspace = generateId(IdType.Workspace);
  expect((await f.copy()).statusCode).toBe(403);
  currentWorkspace = workspaceId;
  await db
    .updateTable('accounts')
    .set({ status: 0 })
    .where('id', '=', 'account')
    .execute();
  expect((await f.copy()).statusCode).toBe(403);
  await db
    .updateTable('accounts')
    .set({ status: 1 })
    .where('id', '=', 'account')
    .execute();
  const saved = await f.read();
  expect(saved.type === 'database' && Object.keys(saved.fields)).toEqual([
    f.stage.id,
  ]);
});
it('rejects unreadable collaborative state without changing the stored definition', async () => {
  const f = await fixture();
  // Simulate a preexisting inconsistent snapshot, not a supported write path.
  await db
    .updateTable('nodes')
    .set({
      attributes: {
        type: 'database',
        parentId: rootId,
        name: 'Diverged',
        fields: { [f.stage.id]: f.stage },
      },
    })
    .where('id', '=', f.databaseId)
    .execute();
  expect((await f.copy()).statusCode).toBe(409);
  expect((await f.read()).name).toBe('Diverged');
});

it('refuses ambiguous original names, locked databases and revoked devices', async () => {
  const f = await fixture();
  await f.update(f.databaseId, (node) =>
    node.type === 'database'
      ? {
          ...node,
          fields: {
            ...node.fields,
            duplicate: { ...f.stage, id: 'duplicate' },
          },
        }
      : null
  );
  expect((await f.copy()).statusCode).toBe(409);
  const locked = await fixture();
  await locked.update(locked.databaseId, (node) =>
    node.type === 'database' ? { ...node, locked: true } : null
  );
  expect((await locked.copy()).statusCode).toBe(403);
  const device = await fixture();
  await db.deleteFrom('devices').where('id', '=', 'device').execute();
  expect((await device.copy()).statusCode).toBe(403);
  await db
    .insertInto('devices')
    .values({ id: 'device', account_id: 'account' } as never)
    .execute();
  const saved = await device.read();
  expect(saved.type === 'database' && Object.keys(saved.fields)).toEqual([
    device.stage.id,
  ]);
});

it('does not let orphan values in another database affect companion eligibility', async () => {
  const selected = await fixture();
  const other = await fixture();
  await other.update(other.recordId, (record) =>
    record.type === 'record'
      ? {
          ...record,
          fields: {
            [selected.field.id]: { type: 'text', value: 'another database' },
          },
        }
      : null
  );
  expect((await selected.copy()).statusCode).toBe(204);
  const foreign = await other.read(other.recordId);
  expect(
    foreign.type === 'record' && foreign.fields[selected.field.id]
  ).toEqual({ type: 'text', value: 'another database' });
});

it('renames preserved text and adds the original-name People column atomically, retaining real assignments and text on replay', async () => {
  const f = await fixture(true, 'アサイン');
  const field: FieldAttributes = {
    id: f.field.id,
    name: 'アサイン',
    index: f.field.index,
    type: 'collaborator',
  };
  expect((await f.copy({ sourceField: f.stage, field })).statusCode).toBe(204);
  const saved = await f.read();
  expect(saved.type === 'database' && saved.fields[f.stage.id]).toEqual({
    ...f.stage,
    name: 'アサイン(文字列変換)',
  });
  const assignment = await app.inject({
    method: 'PUT',
    url: f.base + '/records/' + f.recordId + '/fields/' + field.id,
    payload: { ids: [userId] },
  });
  expect(assignment.statusCode, assignment.body).toBe(204);
  expect(
    (
      await f.copy({
        sourceField: { ...f.stage, name: 'アサイン(文字列変換)' },
        field,
      })
    ).statusCode
  ).toBe(204);
  const record = await f.read(f.recordId);
  expect(record.type === 'record' && record.fields).toEqual({
    [f.stage.id]: { type: 'text', value: 'keep text' },
    [field.id]: { type: 'string_array', value: [userId] },
  });
  expect(await f.read()).toEqual(saved);
});
it('accepts the exact preserved suffix once, but rejects arbitrary renames and occupied suffixes or native names', async () => {
  const f = await fixture();
  await f.update(f.databaseId, (node) =>
    node.type === 'database'
      ? {
          ...node,
          fields: {
            ...node.fields,
            [f.stage.id]: { ...f.stage, name: 'Stage(文字列変換)' },
          },
        }
      : null
  );
  expect((await f.copy()).statusCode).toBe(204);
  expect((await f.copy()).statusCode).toBe(204);
  const edited = await fixture();
  await edited.update(edited.databaseId, (node) =>
    node.type === 'database'
      ? {
          ...node,
          fields: {
            ...node.fields,
            [edited.stage.id]: { ...edited.stage, name: 'Local text' },
          },
        }
      : null
  );
  expect((await edited.copy()).statusCode).toBe(409);
  for (const name of ['Stage', 'Stage(文字列変換)']) {
    const blocked = await fixture();
    await blocked.update(blocked.databaseId, (node) =>
      node.type === 'database'
        ? {
            ...node,
            fields: {
              ...node.fields,
              other: { ...blocked.stage, id: 'other', name },
            },
          }
        : null
    );
    const before = await blocked.read();
    expect((await blocked.copy()).statusCode).toBe(409);
    expect(await blocked.read()).toEqual(before);
  }
});

it('keeps default usage compatibility and lightweight readback, including null/mismatched parents and workspace boundaries', async () => {
  const selected = await fixture();
  const other = await fixture();
  const seed = await db
    .selectFrom('nodes')
    .select([
      'root_id',
      'created_by',
      'created_at',
      'workspace_id',
      'attributes',
    ])
    .where('id', '=', other.recordId)
    .executeTakeFirstOrThrow();
  const legacy = async (
    key: string,
    parent: string | null,
    databaseId: string,
    workspace = workspaceId,
    type = 'record'
  ) => {
    await db
      .insertInto('nodes')
      .values({
        ...seed,
        id: generateId(IdType.Record),
        workspace_id: workspace,
        revision: '1',
        attributes: {
          type,
          name: 'Legacy synthetic',
          parentId: parent,
          databaseId,
          fields: { [key]: { type: 'text', value: 'keep' } },
        },
      })
      .execute();
  };
  await legacy('null-parent', null, selected.databaseId);
  await legacy('mismatch-parent', other.databaseId, selected.databaseId);
  await legacy('normal-parent', selected.databaseId, selected.databaseId);
  await legacy(
    'foreign-workspace',
    selected.databaseId,
    selected.databaseId,
    'foreign'
  );
  await legacy('other-database', other.databaseId, other.databaseId);
  await legacy(
    'not-a-record',
    selected.databaseId,
    selected.databaseId,
    workspaceId,
    'page'
  );
  const read = (suffix: string) =>
    app.inject({ method: 'GET', url: selected.base + suffix });
  const normal = (await read('')).json();
  expect(normal.usedFields.sort()).toEqual([
    'mismatch-parent',
    'normal-parent',
    'null-parent',
  ]);
  expect(normal.supportsTextCompanions).toBe(true);
  const explicit = (await read('?includeUsage=true')).json();
  explicit.usedFields.sort();
  expect(explicit).toEqual(normal);
  const lightweight = (await read('?includeUsage=false')).json();
  expect(lightweight).not.toHaveProperty('usedFields');
  expect(lightweight).toEqual({
    id: normal.id,
    parentId: normal.parentId,
    fields: normal.fields,
    views: normal.views,
    supportsTextCompanions: true,
  });
  expect((await read('?includeUsage=invalid')).statusCode).toBe(400);
  // A malformed row must still prevent the nonempty original from being renamed.
  await legacy(selected.stage.id, null, selected.databaseId);
  expect((await selected.copy()).statusCode).toBe(409);
});
it('applies migration57 after the actual55/56 objects, retains all rows, rolls back, and recreates a valid partial index', async () => {
  const before = await db
    .selectFrom('nodes')
    .selectAll()
    .orderBy('id')
    .execute();
  const appearance = (await pg.query('SELECT * FROM server_appearance')).rows;
  const valid = async () =>
    (
      await pg.query(
        "SELECT i.indisvalid, i.indisready FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='nodes_workspace_record_database_mismatch_idx'"
      )
    ).rows;
  await indexRecordDatabaseMismatches.up!(db);
  expect(await valid()).toEqual([{ indisvalid: true, indisready: true }]);
  expect(
    await db.selectFrom('nodes').selectAll().orderBy('id').execute()
  ).toEqual(before);
  await indexRecordDatabaseMismatches.down!(db);
  expect(await valid()).toEqual([]);
  expect(
    (
      await pg.query(
        "SELECT to_regclass('notion_zip_source_lookup') IS NOT NULL AS retained"
      )
    ).rows
  ).toEqual([{ retained: true }]);
  expect((await pg.query('SELECT * FROM server_appearance')).rows).toEqual(
    appearance
  );
  await indexRecordDatabaseMismatches.up!(db);
  expect(await valid()).toEqual([{ indisvalid: true, indisready: true }]);
  expect(
    await db.selectFrom('nodes').selectAll().orderBy('id').execute()
  ).toEqual(before);
  const { enrichmentRecordScope } =
    await import('@colanode/server/lib/notion-enrichment-typed-copy');
  for (const node of before.filter((node) => node.type === 'database')) {
    const old = await sql<{
      id: string;
    }>`SELECT id FROM nodes WHERE workspace_id=${workspaceId} AND type='record' AND (parent_id=${node.id} OR attributes->>'databaseId'=${node.id}) ORDER BY id`.execute(
      db
    );
    const guarded = await sql<{
      id: string;
    }>`SELECT id FROM nodes WHERE workspace_id=${workspaceId} AND type='record' AND ${enrichmentRecordScope(node.id)} ORDER BY id`.execute(
      db
    );
    expect(guarded.rows).toEqual(old.rows);
  }
  // Run the conservative query with the actual partial index present.
  const probe = await sql<{
    count: string;
  }>`SELECT count(*)::text AS count FROM nodes WHERE workspace_id=${workspaceId} AND type='record' AND parent_id IS DISTINCT FROM attributes ->> 'databaseId'`.execute(
    db
  );
  expect(Number(probe.rows[0]?.count)).toBeGreaterThan(0);
});
