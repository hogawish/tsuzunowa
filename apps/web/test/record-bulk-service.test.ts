import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { HTTPError } from 'ky';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import type { RecordFieldsChange } from '@colanode/client/mutations';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { RecordBulkService } from '@colanode/client/services/workspaces/record-bulk-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  type FieldValue,
  generateId,
  getNodeModel,
  IdType,
  type NodeAttributes,
  type RecordAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

const SPACE = generateId(IdType.Space);
const DATABASE = generateId(IdType.Database);
const at = '2026-12-01T00:00:00.000Z';
const tags = (...value: string[]): FieldValue => ({
  type: 'string_array',
  value,
});
const text = (value: string): FieldValue => ({ type: 'text', value });
const option = (id: string) => ({ id, name: id, color: 'blue', index: id });

const setup = async (role = 'editor') => {
  const sqlite = new DatabaseSync(':memory:');
  const statements: string[] = [];
  const database = new Kysely<WorkspaceDatabaseSchema>({
    log: (event) => statements.push(event.query.sql),
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (args) => statement.run(...(args as SQLInputValue[])),
            all: (args) => statement.all(...(args as SQLInputValue[])),
            iterate: (args) => statement.iterate(...(args as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const { error } = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(error).toBeUndefined();

  const states = new Map<string, string>();
  const post = vi.fn((_url: string, { json }: { json: { ids: string[] } }) => ({
    json: async (): Promise<unknown> => ({
      states: json.ids.flatMap((id) => {
        const state = states.get(id);
        return state ? [{ id, revision: '7', state }] : [];
      }),
    }),
  }));
  const addJob = vi.fn();
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    role: 'collaborator',
    status: 1,
    fetchesNodeStates: true,
    account: {
      token: 'token',
      server: { isAvailable: true },
      socket: { wake: () => undefined },
      client: { post },
      app: { jobs: { addJob } },
    },
    collaborations: { getGroupRoles: () => ({}) },
  } as unknown as WorkspaceService;
  const nodes = new NodeService(workspace);
  Object.assign(workspace, {
    nodes,
    mutations: new MutationService(workspace),
  });
  const bulk = new RecordBulkService(workspace);

  const insert = async (
    id: string,
    attributes: Record<string, unknown> & { type: NodeAttributes['type'] },
    createdBy = 'other'
  ) => {
    const doc = new YDoc();
    doc.update(getNodeModel(attributes.type).attributesSchema, attributes);
    states.set(id, doc.getEncodedState());
    await database
      .insertInto('nodes')
      .values({
        id,
        root_id: SPACE,
        attributes: JSON.stringify(attributes),
        created_at: at,
        created_by: createdBy,
        local_revision: '0',
        server_revision: '7',
      })
      .execute();
  };
  await insert(SPACE, {
    type: 'space',
    name: 'Studio',
    visibility: 'private',
    collaborators: { member: role },
  });
  await insert(DATABASE, {
    type: 'database',
    name: 'Shots',
    parentId: SPACE,
    fields: {
      note: { id: 'note', type: 'text', name: 'Note', index: 'a0' },
      tags: {
        id: 'tags',
        type: 'multi_select',
        name: 'Tags',
        index: 'a1',
        options: { a: option('a'), b: option('b'), c: option('c') },
      },
    },
  });

  return {
    addJob,
    bulk,
    database,
    nodes,
    post,
    statements,
    states,
    row: async (
      fields: Record<string, FieldValue> = {},
      createdBy?: string,
      locked?: boolean
    ) => {
      const id = generateId(IdType.Record);
      await insert(
        id,
        {
          type: 'record',
          parentId: DATABASE,
          databaseId: DATABASE,
          name: 'Row',
          ...(locked ? { locked: true } : {}),
          fields,
        },
        createdBy
      );
      return id;
    },
    change: (
      recordIds: string[],
      change: RecordFieldsChange,
      fieldId = 'tags'
    ) =>
      bulk.setField({
        type: 'record.fields.set',
        userId: 'member',
        databaseId: DATABASE,
        recordIds,
        fieldId,
        change,
      }),
    fields: async (id: string) => {
      const row = await database
        .selectFrom('nodes')
        .select('attributes')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      return (JSON.parse(row.attributes) as RecordAttributes).fields;
    },
    queue: async () =>
      (
        await database
          .selectFrom('mutations')
          .selectAll()
          .orderBy('id', 'asc')
          .execute()
      ).map(({ type, data }) => ({ type, data: JSON.parse(data) })),
  };
};

let env: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  env = await setup();
});
afterEach(() => env.database.destroy());

it('changes many rows in one transaction, each with an update of its own', async () => {
  const ids = [];
  for (let index = 0; index < 100; index++)
    ids.push(await env.row({ note: text(`Row ${index}`), tags: tags('a') }));
  env.statements.length = 0;

  expect(await env.change(ids, { action: 'add', optionIds: ['b'] })).toEqual({
    waitFor: 0,
    failures: [],
  });
  expect(env.statements.filter((sql) => sql === 'begin')).toHaveLength(1);
  // Their states were asked for together.
  expect(env.post).toHaveBeenCalledTimes(1);
  expect(env.addJob).toHaveBeenCalledTimes(1);
  expect(await env.fields(ids[42]!)).toEqual({
    note: text('Row 42'),
    tags: tags('a', 'b'),
  });

  const queue = await env.queue();
  expect(queue.map(({ data }) => data.nodeId).sort()).toEqual([...ids].sort());
  // What is sent leads the server to the same row.
  const sent = queue.find(({ data }) => data.nodeId === ids[42])!;
  const doc = new YDoc(env.states.get(ids[42]!));
  doc.applyUpdate(sent.data.data);
  expect(doc.getObject<RecordAttributes>().fields).toEqual(
    await env.fields(ids[42]!)
  );
});

it('adds to and takes from what each row holds, and replaces and clears it', async () => {
  const [one, two] = [
    await env.row({ tags: tags('a') }),
    await env.row({ tags: tags('b') }),
  ];
  await env.change([one, two], { action: 'add', optionIds: ['b', 'c'] });
  expect((await env.fields(one)).tags).toEqual(tags('a', 'b', 'c'));
  expect((await env.fields(two)).tags).toEqual(tags('b', 'c'));
  await env.change([one, two], { action: 'remove', optionIds: ['b', 'c'] });
  expect((await env.fields(one)).tags).toEqual(tags('a'));
  expect((await env.fields(two)).tags).toBeUndefined();
  await env.change([one, two], { action: 'set', value: tags('c') });
  expect((await env.fields(one)).tags).toEqual(tags('c'));
  await env.change([one, two], { action: 'set', value: null });
  expect((await env.fields(one)).tags).toBeUndefined();
});

it('queues nothing for a row that stays as it is', async () => {
  const id = await env.row({ tags: tags('a') });
  await env.change([id], { action: 'add', optionIds: ['a'] });
  await env.change([id], { action: 'remove', optionIds: ['b'] });
  expect(await env.queue()).toEqual([]);
});

it('says which rows it left alone, and changes the others', async () => {
  env = await setup('viewer');
  const mine = await env.row({}, 'member');
  const theirs = await env.row();
  const gone = generateId(IdType.Record);
  const { failures } = await env.change(
    [mine, theirs, gone],
    { action: 'set', value: text('Done') },
    'note'
  );
  expect(failures).toEqual([
    { id: theirs, reason: 'You are not allowed to edit it.' },
    { id: gone, reason: 'The row is not here any more.' },
  ]);
  expect((await env.fields(mine)).note).toEqual(text('Done'));
  expect((await env.fields(theirs)).note).toBeUndefined();
});

it('changes a row by itself when its state cannot be read', async () => {
  const [held, missing] = [await env.row(), await env.row()];
  env.states.delete(missing);
  const { failures } = await env.change([held, missing], {
    action: 'add',
    optionIds: ['a'],
  });
  expect(failures).toEqual([]);
  expect((await env.fields(missing)).tags).toEqual(tags('a'));
  expect((await env.queue()).map(({ type }) => type).sort()).toEqual([
    'node.edit',
    'node.update',
  ]);
  // The next change goes on top of the one that waits.
  await env.change([held, missing], { action: 'add', optionIds: ['b'] });
  expect((await env.fields(missing)).tags).toEqual(tags('a', 'b'));
  expect((await env.fields(held)).tags).toEqual(tags('a', 'b'));
});

it('changes nothing while the server takes no more requests', async () => {
  const id = await env.row();
  env.post.mockImplementationOnce(() => ({
    json: async () => {
      throw new HTTPError(
        new Response(null, { status: 429, headers: { 'retry-after': '9' } }),
        new Request('http://localhost/'),
        {} as never
      );
    },
  }));
  const change = { action: 'add' as const, optionIds: ['a'] };
  expect(await env.change([id], change)).toEqual({
    waitFor: 9000,
    failures: [],
  });
  expect(await env.fields(id)).toEqual({});
  expect((await env.change([id], change)).waitFor).toBe(0);
  expect((await env.fields(id)).tags).toEqual(tags('a'));
});

it('refuses a column or an option that is gone, and too many rows', async () => {
  const id = await env.row();
  const add = (optionIds: string[]) => ({ action: 'add' as const, optionIds });
  await expect(env.change([id], add(['a']), 'other')).rejects.toThrow(
    'The column is not here any more.'
  );
  await expect(env.change([id], add(['a']), 'note')).rejects.toThrow(
    'The type of the column was changed.'
  );
  await expect(env.change([id], add(['z']))).rejects.toThrow(
    'An option is not here any more.'
  );
  await expect(
    env.change(
      Array.from({ length: 101 }, () => generateId(IdType.Record)),
      add(['a'])
    )
  ).rejects.toThrow('Up to 100 rows');
  expect(await env.queue()).toEqual([]);
});

it('checks locks again when a selected row was locked before saving', async () => {
  const locked = await env.row({}, undefined, true);
  const open = await env.row();
  const { failures } = await env.change(
    [locked, open],
    { action: 'set', value: text('Done') },
    'note'
  );
  expect(failures).toEqual([{ id: locked, reason: 'This page is locked.' }]);
  expect((await env.fields(locked)).note).toBeUndefined();
  expect((await env.fields(open)).note).toEqual(text('Done'));
});
