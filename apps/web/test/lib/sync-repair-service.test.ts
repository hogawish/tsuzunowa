import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, sql, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeInteractionOpenedMutationHandler } from '@colanode/client/handlers/mutations/nodes/node-interaction-opened';
import { eventBus } from '@colanode/client/lib/event-bus';
import type { AppService } from '@colanode/client/services/app-service';
import { CollaborationService } from '@colanode/client/services/workspaces/collaboration-service';
import { NodeInteractionService } from '@colanode/client/services/workspaces/node-interaction-service';
import { NodeReactionService } from '@colanode/client/services/workspaces/node-reaction-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { SyncRepairService } from '@colanode/client/services/workspaces/sync-repair-service';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import { Synchronizer } from '@colanode/client/services/workspaces/synchronizer';
import { UserService } from '@colanode/client/services/workspaces/user-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  BODY_FORM,
  formatNodeCheck,
  generateId,
  IdType,
  pageAttributesSchema,
  richTextContentSchema,
  type NodeCatchUpInput,
  type NodeCheckInput,
  type NodeCheckOutput,
  type NodeStatesInput,
  type SyncNodeUpdateData,
  type SynchronizerInput,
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
  const server = { failure: undefined as unknown, answerSize: 200 };
  const asked: { path: string; json: unknown }[] = [];
  const answer = (path: string, json: unknown) => {
    if (path === 'node-check') {
      const { ranges, until, rootId: asked } = json as NodeCheckInput;
      const listed = (asked === rootId ? pages : [])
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
      updates: nodes
        .flatMap(({ id, after }) =>
          pages
            .filter((page) => page.id === id)
            .flatMap((page) => page.updates)
            .filter(({ revision }) => BigInt(revision) > BigInt(after))
        )
        .sort((a, b) => Number(a.revision) - Number(b.revision))
        .slice(0, server.answerSize),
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
    archives: { leavesOutContents: false, noteDeleted: () => {} },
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
    .flatMap(({ json }) =>
      (json as NodeCatchUpInput).nodes.map(({ id }) => id)
    );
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
  // Every change in the space brings the stream to its end again.
  f.service.checkLater(rootId, undefined);
  await settled();
  expect(f.asked).toHaveLength(1);

  f.service.retry();
  f.service.checkLater(rootId, undefined);
  await isChecked();
  expect(await f.readNames()).toEqual({ [missing.id]: 'First' });
});

const settled = () => new Promise((resolve) => setTimeout(resolve, 60));
/** Refuses to store one node, until it is told to stop. */
const refuse = async (
  id: string,
  what: 'INSERT ON nodes' | 'UPDATE ON nodes' | 'INSERT ON node_states'
) => {
  await sql
    .raw(
      `CREATE TEMP TRIGGER refuse_${id} BEFORE ${what} WHEN NEW.id = '${id}'
       BEGIN SELECT RAISE(ABORT, 'refused'); END`
    )
    .execute(f.database);
  return () => sql.raw(`DROP TRIGGER refuse_${id}`).execute(f.database);
};
const startAgain = async () => {
  await f.service.invalidate();
  f.service = new SyncRepairService(f.workspace);
  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);
};
const askedFor = (path: string) =>
  f.asked
    .filter((request) => request.path === path)
    .flatMap(({ json }) =>
      path === 'node-catch-up'
        ? (json as NodeCatchUpInput).nodes.map(({ id }) => id)
        : [path]
    );
const begin = async () => {
  await f.setCursor(`${rootId}.node.updates`, '9');
  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);
};

it.each([
  ['the next start', startAgain],
  [
    'the next connection',
    async () => {
      f.service.retry();
      f.service.checkLater(rootId, undefined);
    },
  ],
])('brings a page that could not be stored at %s', async (_, again) => {
  const [refused, other] = [buildPage(2), buildPage(3)];
  f.pages.push(refused, other);
  const allow = await refuse(refused.id, 'INSERT ON nodes');
  await begin();
  await vi.waitFor(async () =>
    expect(await f.readNames()).toEqual({ [other.id]: 'First' })
  );
  await settled();
  expect((await f.readCursors()).repair).toBe('1');

  // It fails again, and only this page is asked for.
  f.asked.length = 0;
  await again();
  await settled();
  expect((await f.readCursors()).repair).toBe('1');
  expect(askedFor('node-check')).toEqual([]);
  expect(new Set(askedFor('node-catch-up'))).toEqual(new Set([refused.id]));

  // Changes in the space alone do not have it asked for once more.
  f.asked.length = 0;
  f.service.checkLater(rootId, undefined);
  await settled();
  expect(f.asked).toEqual([]);

  await allow();
  await again();
  await isChecked();
  expect(await f.readNames()).toEqual({
    [refused.id]: 'First',
    [other.id]: 'First',
  });
  expect(askedFor('node-check')).toEqual([]);
  // Nothing is left behind.
  expect(Object.keys(await f.readCursors()).sort()).toEqual([
    'node.updates',
    'repair',
  ]);
});

it.each(['UPDATE ON nodes', 'INSERT ON node_states'] as const)(
  'goes on past a page that refuses %s, and comes back to it',
  async (what) => {
    const [refused, other] = [buildPage(1), buildPage(2)];
    f.pages.push(refused, other);
    for (const page of f.pages)
      await f.nodes.syncServerNodeUpdate(page.updates[0]!);
    refused.change(3, 'Second');
    other.change(4, 'Second');
    const allow = await refuse(refused.id, what);
    await begin();
    await vi.waitFor(async () =>
      expect(await f.readNames()).toEqual({
        [refused.id]: 'First',
        [other.id]: 'Second',
      })
    );
    await settled();
    expect((await f.readCursors()).repair).toBe('1');

    await allow();
    await startAgain();
    await isChecked();
    expect((await f.readNames())[refused.id]).toBe('Second');
  }
);

it('brings every page once the device can store again, without a new connection', async () => {
  const pages = [1, 2, 3].map(buildPage);
  f.pages.push(...pages);
  const allow = [];
  for (const { id } of pages) allow.push(await refuse(id, 'INSERT ON nodes'));
  await begin();
  await settled();
  expect(await f.readNames()).toEqual({});
  expect((await f.readCursors()).repair).toBe('1');

  for (const each of allow) await each();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
  f.service.checkLater(rootId, undefined);
  await isChecked();
  expect(Object.keys(await f.readNames()).sort()).toEqual(
    pages.map(({ id }) => id).sort()
  );
});

it.each(['before', 'during'])(
  'holds a page once that the stream brings %s the next try',
  async (when) => {
    const page = buildPage(2);
    f.pages.push(page);
    const allow = await refuse(page.id, 'INSERT ON nodes');
    await begin();
    await settled();
    expect((await f.readCursors()).repair).toBe('1');
    await allow();

    const created = vi.fn();
    const subscription = eventBus.subscribe((event) => {
      if (event.type === 'node.created') created(event.node.id);
    });
    const bring = () => f.nodes.syncServerNodeUpdate(page.updates[0]!);
    try {
      if (when === 'before') await bring();
      else {
        const { client } = f.workspace.account;
        const post = client.post.bind(client);
        let isFirst = true;
        vi.spyOn(client, 'post').mockImplementation(((
          ...args: Parameters<typeof post>
        ) => ({
          json: async () => {
            const answer = await post(...args).json();
            if (isFirst) await bring();
            isFirst = false;
            return answer;
          },
        })) as never);
      }
      await startAgain();
      await isChecked();
    } finally {
      eventBus.unsubscribe(subscription);
    }
    expect(await f.readNames()).toEqual({ [page.id]: 'First' });
    expect(created.mock.calls).toEqual([[page.id]]);
  }
);

it('does not hold up another space for a page that is never stored', async () => {
  const refused = buildPage(2);
  f.pages.push(refused);
  await refuse(refused.id, 'INSERT ON nodes');
  const otherRoot = generateId(IdType.Space);
  f.access.add(otherRoot);
  await f.setCursor(`${otherRoot}.node.updates`, '9');
  await f.service.prepareRoot(otherRoot);
  await begin();
  f.service.checkLater(otherRoot, undefined);
  await vi.waitFor(async () =>
    expect((await f.readCursors())[`${otherRoot}.repair`]).toBe('2')
  );
  expect((await f.readCursors()).repair).toBe('1');
});

it.each(['deleted on the server', 'deleted here', 'out of reach by now'])(
  'does not bring back a page that is %s',
  async (how) => {
    const refused = buildPage(2);
    f.pages.push(refused);
    const allow = await refuse(refused.id, 'INSERT ON nodes');
    await begin();
    await settled();
    expect((await f.readCursors()).repair).toBe('1');
    await allow();

    if (how === 'deleted on the server') f.pages.length = 0;
    else if (how === 'deleted here')
      await f.database
        .insertInto('tombstones')
        .values({ id: refused.id, data: '{}', deleted_at: createdAt })
        .execute();
    else f.access.clear();
    await startAgain();
    if (how === 'out of reach by now') await settled();
    else await isChecked();
    expect(await f.readNames()).toEqual({});
  }
);

it('keeps an unsent change to a page that could not be stored', async () => {
  const page = buildPage(1);
  f.pages.push(page);
  await f.nodes.syncServerNodeUpdate(page.updates[0]!);
  const data = new YDoc(page.doc.getState()).update(pageAttributesSchema, {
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
  page.change(6, 'Theirs');
  const allow = await refuse(page.id, 'UPDATE ON nodes');
  await begin();
  await settled();
  expect((await f.readCursors()).repair).toBe('1');
  await allow();
  await startAgain();
  await isChecked();
  const { attributes } = await f.database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', page.id)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(attributes)).toMatchObject({
    name: 'Theirs',
    avatar: 'mine',
  });
  expect(
    await f.database.selectFrom('node_updates').select('node_id').execute()
  ).toEqual([{ node_id: page.id }]);
});

it('goes on asking when an answer has no room for every page', async () => {
  const pages = [1, 2, 3].map(buildPage);
  f.pages.push(...pages);
  for (const page of pages)
    await f.nodes.syncServerNodeUpdate(page.updates[0]!);
  let revision = 10;
  for (const page of pages)
    for (const name of ['Second', 'Third']) page.change(revision++, name);
  f.server.answerSize = 2;
  await begin();
  await isChecked();
  expect(Object.values(await f.readNames())).toEqual([
    'Third',
    'Third',
    'Third',
  ]);
});

it('leaves each small stream before what could not be stored', async () => {
  Object.assign(f.workspace, {
    role: 'owner',
    account: {
      ...f.workspace.account,
      socket: { isConnected: () => false, send: () => false },
    },
    workspace: { name: 'Synthetic' },
  });
  const page = buildPage(1);
  await f.nodes.syncServerNodeUpdate(page.updates[0]!);
  const place = { workspaceId: 'workspace', rootId, revision: '7' };
  const seen = { collaboratorId: 'member', nodeId: page.id };
  const interactions = new NodeInteractionService(f.workspace);
  const reactions = new NodeReactionService(f.workspace);
  Object.assign(f.workspace.nodeCounters, {
    checkCountersForUpdatedNodeInteraction: async () => {},
  });
  const collaborations = new CollaborationService(f.workspace);
  const users = new UserService(f.workspace);
  const streams = {
    'INSERT ON node_interactions': [
      { type: 'node.interactions', rootId },
      interactions.syncServerNodeInteraction.bind(interactions),
      { ...place, ...seen, firstSeenAt: createdAt },
    ],
    'INSERT ON node_reactions': [
      { type: 'node.reactions', rootId },
      reactions.syncServerNodeReaction.bind(reactions),
      { ...place, ...seen, reaction: 'like', createdAt },
    ],
    'INSERT ON collaborations': [
      { type: 'collaborations' },
      collaborations.syncServerCollaboration.bind(collaborations),
      { ...place, nodeId: rootId, role: 'viewer', createdAt },
    ],
    'INSERT ON users': [
      { type: 'users' },
      users.syncServerUser.bind(users),
      {
        ...place,
        id: 'other',
        name: 'Other',
        email: '',
        role: 'owner',
        status: 1,
        createdAt,
      },
    ],
    'DELETE ON nodes': [
      { type: 'node.tombstones', rootId },
      f.nodes.syncServerNodeDelete.bind(f.nodes),
      { ...place, id: page.id, deletedBy: 'owner', deletedAt: createdAt },
    ],
  } as unknown as Record<
    string,
    [SynchronizerInput, (data: never) => Promise<void>, object]
  >;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const [what, [input, process, data]] of Object.entries(streams)) {
    const stream = new Synchronizer(
      f.workspace,
      input,
      `small.${what}`,
      process
    );
    const receive = () =>
      (stream as unknown as { sync: (message: object) => Promise<void> }).sync({
        items: [{ cursor: '7', data }],
      });
    const position = async () => (await f.readCursors())[`small.${what}`];
    try {
      await sql
        .raw(
          `CREATE TEMP TRIGGER refuse_row BEFORE ${what}
           BEGIN SELECT RAISE(ABORT, 'refused'); END`
        )
        .execute(f.database);
      await receive();
      expect(await position(), what).toBeUndefined();
      await sql`DROP TRIGGER refuse_row`.execute(f.database);
      await receive();
      expect(await position(), what).toBe('7');
    } finally {
      stream.destroy();
    }
  }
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

it('leaves the text of a page that it brings up to date as it is', async () => {
  const page = buildPage(1);
  f.pages.push(page);
  await f.nodes.syncServerNodeUpdate(page.updates[0]!);
  page.change(4, 'Second');
  const body = new YDoc();
  const write = (text: string) =>
    body.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: {
        a: {
          id: 'a',
          type: 'paragraph',
          parentId: page.id,
          index: 'a0',
          content: [{ type: 'text', text }],
        },
      },
    })!;
  write('hello');
  const state = body.getState();
  const unsent = write('hello, not sent yet');
  await f.database
    .insertInto('documents')
    .values({
      id: page.id,
      content: JSON.stringify(body.getObject()),
      local_revision: '1',
      server_revision: '3',
      created_at: createdAt,
      created_by: 'member',
    })
    .execute();
  await f.database
    .insertInto('document_states')
    .values({ id: page.id, state, revision: '3' })
    .execute();
  const id = generateId(IdType.Update);
  await f.database
    .insertInto('document_updates')
    .values({ id, document_id: page.id, data: unsent, created_at: createdAt })
    .execute();
  await f.database
    .insertInto('mutations')
    .values({
      id: generateId(IdType.Mutation),
      type: 'document.update',
      data: JSON.stringify({
        documentId: page.id,
        updateId: id,
        data: encodeState(unsent),
        createdAt,
        form: BODY_FORM,
      }),
      created_at: createdAt,
      retries: 0,
    })
    .execute();
  const readBodies = () =>
    Promise.all(
      (
        [
          'documents',
          'document_states',
          'document_updates',
          'mutations',
        ] as const
      ).map((table) => f.database.selectFrom(table).selectAll().execute())
    );
  const before = await readBodies();
  // The cursor is the one from before bodies had another name.
  await f.setCursor(`${rootId}.document.updates`, '3');
  await f.setCursor(`${rootId}.node.updates`, '9');

  await f.service.prepareRoot(rootId);
  f.service.checkLater(rootId, undefined);
  await isChecked();

  expect(await f.readNames()).toEqual({ [page.id]: 'Second' });
  expect(await readBodies()).toEqual(before);
  expect((await f.readCursors())['document.updates']).toBe('3');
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
