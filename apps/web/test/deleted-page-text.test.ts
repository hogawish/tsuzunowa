import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, sql, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it } from 'vitest';

import {
  migrateWorkspaceDatabase,
  type WorkspaceDatabaseSchema,
  workspaceDatabaseMigrations,
} from '@colanode/client/databases/workspace';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  type Block,
  generateId,
  IdType,
  pageAttributesSchema,
  richTextContentSchema,
  type SyncDocumentUpdateData,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const rootId = generateId(IdType.Space);
const pageId = generateId(IdType.Page);
const at = '2026-12-01T00:00:00.000Z';

let directory: string;
let path: string;
let database: Kysely<WorkspaceDatabaseSchema>;

const open = () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(path);
  return new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(query) {
          const statement = sqlite.prepare(query);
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
};

/** Which of these words can still be read in the file on the device. */
const readable = (...words: string[]) => {
  const file = readFileSync(path);
  return words.filter((word) => file.includes(word));
};

const services = () => {
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: { server: { keepsDeleted: false } },
    fetchesNodeStates: false,
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
  } as unknown as WorkspaceService;
  return {
    nodes: new NodeService(workspace),
    documents: new DocumentService(workspace),
  };
};

const common = (revision: string) => ({
  id: generateId(IdType.Update),
  rootId,
  workspaceId: 'workspace',
  createdBy: 'author',
  createdAt: at,
  revision,
  mergedUpdates: null,
});

const saveName = (doc: YDoc, name: string, revision: string) =>
  services().nodes.syncServerNodeUpdate({
    ...common(revision),
    nodeId: pageId,
    hasDocument: true,
    data: encodeState(
      doc.update(pageAttributesSchema, {
        type: 'page',
        parentId: rootId,
        name,
      })!
    ),
  } as SyncNodeUpdateData);

const saveBody = (doc: YDoc, text: string, revision: string) =>
  services().documents.syncServerDocumentUpdate({
    ...common(revision),
    documentId: pageId,
    data: encodeState(
      doc.update(richTextContentSchema, {
        type: 'rich_text',
        blocks: {
          one: {
            id: 'one',
            type: 'paragraph',
            parentId: pageId,
            index: 'a0',
            content: [{ type: 'text', text }],
          } as Block,
        },
      })!
    ),
  } as SyncDocumentUpdateData);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'tsuzunowa-deleted-text-'));
  path = join(directory, 'workspace.db');
  database = open();
});

afterEach(async () => {
  await database.destroy();
  rmSync(directory, { recursive: true, force: true });
});

it('leaves no word of a deleted page in the file', async () => {
  await migrateWorkspaceDatabase(database);
  const name = new YDoc();
  const body = new YDoc();
  // The body is long enough to need pages of its own in the file.
  await saveName(name, 'walrusname', '1');
  await saveBody(body, `quokkabody ${'filler '.repeat(4000)}`, '1');
  await saveName(name, 'ocelotname', '2');
  await saveBody(body, `narwhalbody ${'filler '.repeat(3000)}`, '2');
  expect(readable('ocelotname', 'narwhalbody')).toHaveLength(2);

  await services().nodes.syncServerNodeDelete({
    id: pageId,
    rootId,
    workspaceId: 'workspace',
    deletedBy: 'author',
    deletedAt: at,
    revision: '3',
  });

  expect(
    readable('walrusname', 'ocelotname', 'quokkabody', 'narwhalbody', 'filler')
  ).toEqual([]);
});

it('clears the words an earlier version left in its search indexes', async () => {
  const before = Object.fromEntries(
    Object.entries(workspaceDatabaseMigrations).filter(
      ([name]) => name < '00026'
    )
  );
  const { error } = await new Migrator({
    db: database,
    provider: { getMigrations: async () => before },
  }).migrateToLatest();
  expect(error).toBeUndefined();
  await sql`insert into node_texts (id, name) values ('gone', 'walrusname')`.execute(
    database
  );
  await sql`insert into document_texts (id, text) values ('gone', 'quokkabody')`.execute(
    database
  );
  await sql`delete from document_texts where id = 'gone'`.execute(database);
  await database.destroy();
  expect(readable('walrusname', 'quokkabody')).toHaveLength(2);

  database = open();
  await migrateWorkspaceDatabase(database);

  expect(readable('walrusname', 'quokkabody')).toEqual([]);
  const { rows } = await sql`
    select name from sqlite_master where name in ('node_texts', 'document_texts')
  `.execute(database);
  expect(rows).toEqual([]);
});
