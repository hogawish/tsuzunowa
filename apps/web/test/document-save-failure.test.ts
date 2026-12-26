import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { Mediator } from '@colanode/client/handlers/mediator';
import type { AppService } from '@colanode/client/services/app-service';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  generateId,
  IdType,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

/** This device, with its real database. */
const setup = async () => {
  const sqlite = new DatabaseSync(':memory:');
  const database = new Kysely<WorkspaceDatabaseSchema>({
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
  await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();

  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    role: 'admin',
    chatEnabled: true,
    canReadCachedNode: async () => true,
    account: { id: 'account', app: { jobs: { addJob: vi.fn() } } },
    collaborations: { getGroupRoles: () => ({}) },
    mutations: { scheduleSync: vi.fn() },
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  } as unknown as WorkspaceService;
  Object.assign(workspace, {
    documents: new DocumentService(workspace),
    nodes: new NodeService(workspace),
  });

  const space = generateId(IdType.Space);
  const page = generateId(IdType.Page);
  await workspace.nodes.createNode({
    id: space,
    attributes: {
      type: 'space',
      name: 'Team',
      collaborators: { member: 'admin' },
    },
  });
  await workspace.nodes.createNode({
    id: page,
    parentId: space,
    attributes: { type: 'page', name: 'Notes', parentId: space },
  });

  const mediator = new Mediator({
    getWorkspace: () => workspace,
  } as unknown as AppService);
  return {
    database,
    sqlite,
    workspace,
    page,
    save: (update: Uint8Array, documentId = page) =>
      mediator.executeMutation({
        type: 'document.update',
        userId: 'member',
        documentId,
        update: encodeState(update),
      }),
    text: async () => {
      const row = await database
        .selectFrom('documents')
        .select('content')
        .where('id', '=', page)
        .executeTakeFirst();
      return row
        ? Object.values((JSON.parse(row.content) as RichTextContent).blocks)
            .map((block) => block.content?.[0]?.text)
            .join('|')
        : null;
    },
  };
};

const write = (page: string, text: string, ydoc = new YDoc()) =>
  ydoc.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: {
      line: {
        id: 'line',
        type: 'paragraph',
        parentId: page,
        index: 'a0',
        content: [{ type: 'text', text }],
      },
    },
  })!;

let device: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  device = await setup();
});
afterEach(() => device.database.destroy());

it('says that a body it cannot read was not saved', async () => {
  const ydoc = new YDoc();
  await device.save(write(device.page, 'kept', ydoc));
  // Takes away the type and the blocks as well.
  const result = await device.save(ydoc.undo()!);
  expect(result).toMatchObject({
    success: false,
    error: { code: 'document_invalid' },
  });
  expect(await device.text()).toBe('kept');
});

it('says that writing to this device failed, and takes the same edit later', async () => {
  device.sqlite.exec(`CREATE TRIGGER full BEFORE INSERT ON document_updates
    BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
  const update = write(device.page, 'typed');
  expect(await device.save(update)).toMatchObject({
    success: false,
    error: { code: 'document_update_failed' },
  });
  expect(await device.text()).toBeNull();

  device.sqlite.exec('DROP TRIGGER full');
  expect((await device.save(update)).success).toBe(true);
  expect(await device.text()).toBe('typed');
});

it('tells a page that is gone from one that may not be edited', async () => {
  const update = write(device.page, 'typed');
  expect(await device.save(update, generateId(IdType.Page))).toMatchObject({
    success: false,
    error: { code: 'node_not_found' },
  });

  Object.assign(device.workspace, { userId: 'someone-else', role: 'guest' });
  expect(await device.save(update)).toMatchObject({
    success: false,
    error: { code: 'document_update_forbidden' },
  });
});

it('takes an edit that it already has without an error', async () => {
  const update = write(device.page, 'typed');
  expect((await device.save(update)).success).toBe(true);
  expect((await device.save(update)).success).toBe(true);
  expect(await device.text()).toBe('typed');
});
