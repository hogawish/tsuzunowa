import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeInteractionOpenedMutationHandler } from '@colanode/client/handlers/mutations/nodes/node-interaction-opened';
import { eventBus } from '@colanode/client/lib/event-bus';
import type { AppService } from '@colanode/client/services/app-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { SyncRepairService } from '@colanode/client/services/workspaces/sync-repair-service';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  formatNodeCheck,
  generateId,
  IdType,
  pageAttributesSchema,
  type NodeCatchUpInput,
  type NodeCheckInput,
  type NodeCheckOutput,
  type NodeStatesInput,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const rootId = generateId(IdType.Space);
const createdAt = '2026-12-01T00:00:00.000Z';

const buildPage = (revision: number) => {
  const id = generateId(IdType.Page);
  const doc = new YDoc();
  const updates: SyncNodeUpdateData[] = [];
  const change = (revision: number, name: string) => {
    const data = doc.update(pageAttributesSchema, {
      type: 'page',
      name,
      parentId: rootId,
    })!;
    updates.push({
      id: generateId(IdType.Update),
      nodeId: id,
      rootId,
      workspaceId: 'workspace',
      createdBy: 'owner',
      createdAt,
      revision: String(revision),
      hasDocument: false,
      data: encodeState(data),
      mergedUpdates: null,
    });
  };
  change(revision, 'First');
  return { id, doc, updates, change };
};
type Page = ReturnType<typeof buildPage>;

const build = async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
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
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();

  const pages: Page[] = [];
  const server = { failure: undefined as unknown };
  const asked: { path: string; json: unknown }[] = [];
  const answer = (path: string, json: unknown) => {
    if (path === 'node-check') {
      const { ranges, until } = json as NodeCheckInput;
      const listed = pages
        .map(({ id, updates }) => ({
          id,
          revision: updates.at(-1)!.revision,
        }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      const nodes = ranges.flatMap(({ from, hash }, index) => {
        const end = ranges[index + 1]?.from ?? until;
        const inside = listed.filter(
          ({ id }) => id >= from && (end === undefined || id < end)
        );
        const own = createHash('sha256')
          .update(formatNodeCheck(inside))
          .digest('hex');
        return own === hash ? [] : inside;
      });
      return {
        nodes: nodes.map(({ id, revision }) => [id, revision]),
        next: null,
      } satisfies NodeCheckOutput;
    }
    if (path === 'node-states') {
      const { ids } = json as NodeStatesInput;
      return {
        states: pages
          .filter(({ id }) => ids.includes(id))
          .map(({ id, doc, updates }) => ({
            id,
            revision: updates.at(-1)!.revision,
            state: encodeState(doc.getState()),
          })),
      };
    }
    const { nodes } = json as NodeCatchUpInput;
    return {
      updates: nodes.flatMap(({ id, after }) =>
        pages
          .filter((page) => page.id === id)
          .flatMap((page) => page.updates)
          .filter(({ revision }) => BigInt(revision) > BigInt(after))
      ),
    };
  };
  const post = (url: string, { json }: { json: unknown }) => ({
    json: async () => {
      const path = url.split('/').at(-1)!;
      asked.push({ path, json });
      if (server.failure) throw server.failure;
      return answer(path, json);
    },
  });
  const attributes = { nodeCheck: true as boolean | undefined };
  const access = new Set([rootId]);
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: { client: { post }, app: {}, server: { server: { attributes } } },
    archives: { leavesOutContents: false },
    fetchesNodeStates: true,
    collaborations: {
      getCollaboration: (id: string) => (access.has(id) ? {} : undefined),
    },
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
  } as unknown as WorkspaceService;
  const nodes = new NodeService(workspace);
  Object.assign(workspace, { nodes });

  const setCursor = (key: string, value: string) =>
    database
      .insertInto('cursors')
      .values({ key, value, created_at: createdAt })
      .execute();
  const readCursors = async () =>
    Object.fromEntries(
      (await database.selectFrom('cursors').selectAll().execute()).map(
        (row) => [row.key.replace(`${rootId}.`, ''), String(row.value)]
      )
    );
  const readNames = async () =>
    Object.fromEntries(
      (
        await database
          .selectFrom('nodes')
          .select(['id', 'attributes'])
          .execute()
      ).map((row) => [row.id, JSON.parse(row.attributes).name])
    );
  return {
    database,
    workspace,
    service: new SyncRepairService(workspace),
    nodes,
    pages,
    server,
    asked,
    attributes,
    access,
    setCursor,
    readCursors,
    readNames,
  };
};

let f: Awaited<ReturnType<typeof build>>;
beforeEach(async () => {
  // No wait before a check.
  vi.spyOn(Math, 'random').mockReturnValue(0);
  f = await build();
});
afterEach(async () => {
  await f.service.invalidate();
  vi.restoreAllMocks();
  await f.database.destroy();
});

const isChecked = () =>
  vi.waitFor(async () => expect((await f.readCursors()).repair).toBe('2'));

it('brings what was passed over, and asks for nothing else', async () => {
  const [held, missing, behind] = [buildPage(1), buildPage(2), buildPage(3)];
  f.pages.push(held, missing, behind);
  for (const page of [held, behind])
    await f.nodes.syncServerNodeUpdate(page.updates[0]!);
  behind.change(4, 'Second');
  await f.setCursor(`${rootId}.node.updates`, '9');

  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);
  await isChecked();

  expect(await f.readNames()).toEqual({
    [held.id]: 'First',
    [missing.id]: 'First',
    [behind.id]: 'Second',
  });
  const named = f.asked
    .filter(({ path }) => path === 'node-catch-up')
    .flatMap(({ json }) => (json as NodeCatchUpInput).nodes.map(({ id }) => id));
  expect(new Set(named)).toEqual(new Set([missing.id, behind.id]));
  // The stream goes on from where it was.
  expect((await f.readCursors())['node.updates']).toBe('9');

  // Once is enough, also after another start.
  f.asked.length = 0;
  const later = new SyncRepairService(f.workspace);
  await later.prepareRoot(rootId);
  later.checkLater(rootId, undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(f.asked).toEqual([]);
});

it('begins at once with the space of the open page', async () => {
  vi.mocked(Math.random).mockReturnValue(0.5);
  const missing = buildPage(1);
  f.pages.push(missing);
  await f.setCursor(`${rootId}.node.updates`, '9');
  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(f.asked).toEqual([]);

  f.service.open(rootId);
  await isChecked();
  expect(await f.readNames()).toEqual({ [missing.id]: 'First' });
});

it('begins at once when the page was open before', async () => {
  vi.mocked(Math.random).mockReturnValue(0.5);
  await f.setCursor(`${rootId}.node.updates`, '9');
  await f.service.prepareRoot(rootId);
  f.service.open(rootId);
  f.service.checkLater(rootId, undefined);
  await isChecked();
});

it('compares when it learns late that the server can', async () => {
  const missing = buildPage(1);
  f.pages.push(missing);
  await f.setCursor(`${rootId}.node.updates`, '9');
  // The server could not be reached when the streams started.
  f.attributes.nodeCheck = undefined;
  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);
  f.attributes.nodeCheck = true;
  f.service.checkLater(rootId, undefined);
  await vi.waitFor(async () =>
    expect(await f.readNames()).toEqual({ [missing.id]: 'First' })
  );
  // The small streams still have to be read again, at the next start.
  expect((await f.readCursors()).repair).toBeUndefined();
  await f.service.prepareRoot(rootId);
  expect((await f.readCursors()).repair).toBe('1');
});

it('hears again from the server, and only looks at spaces that are read', () => {
  const checkLater = vi.fn();
  const noop = () => {};
  const handler = { syncServerUser: noop, syncServerCollaboration: noop };
  const service = new SyncService({
    ...f.workspace,
    account: {
      app: { meta: { type: 'desktop' } },
      server: { domain: 'example.com' },
    },
    users: handler,
    collaborations: handler,
    nodes: { syncServerNodeUpdate: noop, syncServerNodeDelete: noop },
    nodeInteractions: { syncServerNodeInteraction: noop },
    nodeReactions: { syncServerNodeReaction: noop },
    documents: { syncServerDocumentUpdate: noop },
    syncRepair: { checkLater },
  } as unknown as WorkspaceService);
  try {
    const roots = (
      service as unknown as { rootSynchronizers: Map<string, unknown> }
    ).rootSynchronizers;
    roots.set('read', { filesAfter: '7', nodeUpdates: { caughtUp: true } });
    roots.set('reading', { nodeUpdates: { caughtUp: false } });
    const publish = (domain: string) =>
      eventBus.publish({
        type: 'server.updated',
        server: { domain },
      } as never);
    publish('other.example.com');
    expect(checkLater).not.toHaveBeenCalled();
    publish('example.com');
    expect(checkLater.mock.calls).toEqual([['read', '7']]);
  } finally {
    eventBus.unsubscribe(
      (service as unknown as { eventSubscriptionId: string })
        .eventSubscriptionId
    );
  }
});

it('takes a database or any other page as open, however often it was opened', async () => {
  vi.mocked(Math.random).mockReturnValue(0.5);
  const page = buildPage(1);
  await f.nodes.syncServerNodeUpdate(page.updates[0]!);
  await f.database
    .insertInto('node_interactions')
    .values({
      node_id: page.id,
      root_id: rootId,
      collaborator_id: 'member',
      revision: '1',
      last_opened_at: new Date().toISOString(),
    })
    .execute();
  Object.assign(f.workspace, { syncRepair: f.service });
  const missing = buildPage(2);
  f.pages.push(page, missing);
  await f.setCursor(`${rootId}.node.updates`, '9');
  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);

  await new NodeInteractionOpenedMutationHandler({
    getWorkspace: () => f.workspace,
  } as unknown as AppService).handleMutation({
    type: 'node.interaction.opened',
    userId: 'member',
    nodeId: page.id,
  });
  await isChecked();
  expect(await f.readNames()).toMatchObject({ [missing.id]: 'First' });
});

it('keeps what was written here and not sent yet', async () => {
  const page = buildPage(1);
  f.pages.push(page);
  await f.nodes.syncServerNodeUpdate(page.updates[0]!);
  const unsent = generateId(IdType.Page);
  await f.database
    .insertInto('nodes')
    .values({
      id: unsent,
      root_id: rootId,
      attributes: JSON.stringify({
        type: 'page',
        name: 'Unsent',
        parentId: rootId,
      }),
      created_at: createdAt,
      created_by: 'member',
      local_revision: '0',
      server_revision: '0',
    })
    .execute();
  const local = new YDoc(page.doc.getState());
  const data = local.update(pageAttributesSchema, {
    type: 'page',
    name: 'First',
    avatar: 'mine',
    parentId: rootId,
  })!;
  await f.database
    .insertInto('node_updates')
    .values({
      id: generateId(IdType.Update),
      node_id: page.id,
      data,
      created_at: createdAt,
    })
    .execute();
  const other = buildPage(5);
  f.pages.push(other);
  page.change(6, 'Theirs');
  await f.setCursor(`${rootId}.node.updates`, '9');

  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);
  await isChecked();

  expect(await f.readNames()).toMatchObject({
    [unsent]: 'Unsent',
    [other.id]: 'First',
  });
  const both = await f.database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', page.id)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(both.attributes)).toMatchObject({
    name: 'Theirs',
    avatar: 'mine',
  });
  expect(
    await f.database.selectFrom('node_updates').select('node_id').execute()
  ).toEqual([{ node_id: page.id }]);
});

it('tries again when the server could not be asked', async () => {
  const missing = buildPage(1);
  f.pages.push(missing);
  await f.setCursor(`${rootId}.node.updates`, '9');
  await f.service.prepareRoot(rootId);
  f.server.failure = new Error('offline');
  f.service.checkLater(rootId, undefined);
  await vi.waitFor(() => expect(f.asked).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await f.readCursors()).repair).toBe('1');

  f.server.failure = undefined;
  f.service.checkLater(rootId, undefined);
  await isChecked();
  expect(await f.readNames()).toEqual({ [missing.id]: 'First' });
});

it('writes nothing of a space that was taken away', async () => {
  f.pages.push(buildPage(1));
  await f.setCursor(`${rootId}.node.updates`, '9');
  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);
  f.access.clear();
  await f.service.invalidate(rootId);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await f.readNames()).toEqual({});
});

it('reads the small streams again once, and leaves the others', async () => {
  const kept = {
    'files.node.updates': '9',
    files: '7',
    'record.results': '5',
  };
  for (const [key, value] of Object.entries({
    ...kept,
    'files.somepage': '1',
    'node.tombstones': '4',
    'node.reactions': '3',
    'node.interactions.chat-disabled': '2',
  }))
    await f.setCursor(`${rootId}.${key}`, value);
  await f.service.prepareRoot(rootId);
  expect(await f.readCursors()).toEqual({ ...kept, repair: '1' });

  await f.setCursor(`${rootId}.node.tombstones`, '4');
  await f.service.prepareRoot(rootId);
  expect((await f.readCursors())['node.tombstones']).toBe('4');
});

it('has nothing to repair on a new device or with an earlier server', async () => {
  f.attributes.nodeCheck = undefined;
  await f.setCursor(`${rootId}.node.updates`, '9');
  await f.service.prepareRoot(rootId);
  await f.service.prepareWorkspace();
  expect(await f.readCursors()).toEqual({ 'node.updates': '9' });

  f.attributes.nodeCheck = true;
  const other = generateId(IdType.Space);
  await f.service.prepareRoot(other);
  expect((await f.readCursors())[`${other}.repair`]).toBe('2');
});
