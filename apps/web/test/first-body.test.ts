import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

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

/** A device, with its real database. */
const setup = async (page: string) => {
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
    workspace,
    save: (update: Uint8Array, documentId = page) =>
      mediator.executeMutation({
        type: 'document.update',
        userId: 'member',
        documentId,
        update: encodeState(update),
      }),
    texts: async () => {
      const row = await database
        .selectFrom('documents')
        .select('content')
        .where('id', '=', page)
        .executeTakeFirstOrThrow();
      return Object.values((JSON.parse(row.content) as RichTextContent).blocks)
        .map((block) => block.content?.[0]?.text)
        .sort();
    },
    /** What this device has yet to send. */
    unsent: () =>
      database
        .selectFrom('document_updates')
        .select(['id', 'data'])
        .where('document_id', '=', page)
        .orderBy('id')
        .execute(),
  };
};

const write = (page: string, id: string, text: string) =>
  new YDoc().update(richTextContentSchema, {
    type: 'rich_text',
    blocks: {
      [id]: {
        id,
        type: 'paragraph',
        parentId: page,
        index: 'a0',
        content: [{ type: 'text', text }],
      },
    },
  })!;

it('keeps what two devices write in a page that was never saved', async () => {
  // Which one Yjs prefers depends on the random ids of the devices.
  for (let round = 0; round < 6; round++) {
    const page = generateId(IdType.Page);
    const one = await setup(page);
    const two = await setup(page);
    expect((await one.save(write(page, 'a', 'one'))).success).toBe(true);
    expect((await two.save(write(page, 'b', 'two'))).success).toBe(true);

    // The server hands both the same updates, in the order it took them in.
    const sent = [...(await one.unsent()), ...(await two.unsent())];
    expect(sent).toHaveLength(2);
    for (const device of [one, two]) {
      for (const [index, { id, data }] of sent.entries())
        await device.workspace.documents.syncServerDocumentUpdate({
          id,
          documentId: page,
          rootId: 'space',
          workspaceId: 'workspace',
          revision: String(index + 1),
          data: encodeState(data),
          createdAt: new Date().toISOString(),
          createdBy: 'member',
          mergedUpdates: null,
        });
      expect(await device.texts()).toEqual(['one', 'two']);
      expect(await device.unsent()).toEqual([]);
    }
    await one.database.destroy();
    await two.database.destroy();
  }
});
