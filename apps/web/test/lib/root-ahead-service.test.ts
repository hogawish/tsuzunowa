import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, sql, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { RootAheadService } from '@colanode/client/services/workspaces/root-ahead-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  generateId,
  IdType,
  spaceAttributesSchema,
  type NodeCatchUpInput,
  type NodeRole,
  type NodeStatesInput,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

type Collaborators = Record<string, NodeRole>;

/** A space on the server, with a revision for each change to it. */
const buildSpace = (firstRevision: number) => {
  const id = generateId(IdType.Space);
  const doc = new YDoc();
  const updates: SyncNodeUpdateData[] = [];
  const change = (
    revision: number,
    name: string,
    collaborators: Collaborators
  ) => {
    const data = doc.update(spaceAttributesSchema, {
      type: 'space',
      name,
      visibility: 'private',
      collaborators,
    })!;
    updates.push({
      id: generateId(IdType.Update),
      nodeId: id,
      rootId: id,
      workspaceId: 'workspace',
      createdBy: 'owner',
      createdAt: '2026-12-01T00:00:00.000Z',
      revision: String(revision),
      hasDocument: false,
      data: encodeState(data),
      mergedUpdates: null,
    });
  };
  change(firstRevision, 'Before', { owner: 'admin' });
  return { id, doc, updates, change };
};
type Space = ReturnType<typeof buildSpace>;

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

  const spaces: Space[] = [];
  const server = { failure: undefined as unknown };
  let answered: () => void | Promise<void> = () => {};
  const catchUps: string[][] = [];
  const post = vi.fn((path: string, { json }: { json: unknown }) => ({
    json: async () => {
      if (path.endsWith('/node-states')) {
        const { ids } = json as NodeStatesInput;
        return {
          states: spaces
            .filter((space) => ids.includes(space.id))
            .map((space) => ({
              id: space.id,
              revision: space.updates.at(-1)!.revision,
              state: encodeState(space.doc.getState()),
            })),
        };
      }
      const { nodes } = json as NodeCatchUpInput;
      catchUps.push(nodes.map((node) => node.id));
      if (server.failure) throw server.failure;
      const updates = nodes.flatMap((node) =>
        spaces
          .filter((space) => space.id === node.id)
          .flatMap((space) => space.updates)
          .filter((update) => BigInt(update.revision) > BigInt(node.after))
      );
      await answered();
      return { updates };
    },
  }));
  const access = new Set<string>();
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: { client: { post }, app: {} },
    fetchesNodeStates: true,
    collaborations: {
      getCollaboration: (id: string) => (access.has(id) ? {} : undefined),
    },
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
  } as unknown as WorkspaceService;
  const service = new RootAheadService(workspace);
  const nodes = new NodeService(workspace);
  Object.assign(workspace, { nodes, rootAhead: service });

  const add = (...added: Space[]) => {
    for (const space of added) {
      spaces.push(space);
      access.add(space.id);
    }
  };
  const read = async (id: string) => {
    const row = await database
      .selectFrom('nodes')
      .select(['attributes', 'server_revision'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) return undefined;
    const { name, collaborators } = JSON.parse(row.attributes);
    return { name, collaborators, revision: String(row.server_revision) };
  };
  return {
    database,
    nodes,
    service,
    server,
    catchUps,
    access,
    add,
    read,
    onAnswer: (listener: typeof answered) => (answered = listener),
    idle: () =>
      vi.waitFor(() =>
        expect((service as unknown as { running: boolean }).running).toBe(false)
      ),
  };
};

let f: Awaited<ReturnType<typeof build>>;
beforeEach(async () => {
  f = await build();
});
afterEach(async () => {
  await f.service.invalidate();
  vi.useRealTimers();
  await f.database.destroy();
});

const joined: Collaborators = { owner: 'admin', member: 'viewer' };

it.each(['not here yet', 'here as it was made'])(
  'shows a space that is %s as it is now, and the stream passes over it',
  async (how) => {
    const space = buildSpace(5);
    space.change(900, 'Now', joined);
    f.add(space);
    if (how === 'here as it was made')
      await f.nodes.syncServerNodeUpdate(space.updates[0]!);

    f.service.fetch(space.id);
    await f.idle();
    const now = { name: 'Now', collaborators: joined, revision: '900' };
    expect(await f.read(space.id)).toEqual(now);

    for (const update of space.updates)
      await f.nodes.syncServerNodeUpdate(update);
    expect(await f.read(space.id)).toEqual(now);
    // Where the stream has read to is its own business.
    expect(
      await f.database.selectFrom('cursors').selectAll().execute()
    ).toEqual([]);
  }
);

it('holds on to the stream bringing the space at the same moment', async () => {
  const space = buildSpace(5);
  space.change(900, 'Now', joined);
  f.add(space);
  let first = true;
  f.onAnswer(async () => {
    if (first) await f.nodes.syncServerNodeUpdate(space.updates[0]!);
    first = false;
  });
  f.service.fetch(space.id);
  await f.idle();
  expect(await f.read(space.id)).toMatchObject({ name: 'Now' });
});

it('asks for spaces given together in one request', async () => {
  const spaces = [1, 2, 3, 4].map((revision) => buildSpace(revision));
  for (const space of spaces) space.change(900, 'Now', joined);
  f.add(...spaces);
  for (const space of spaces) f.service.fetch(space.id);
  await f.idle();
  for (const space of spaces)
    expect(await f.read(space.id)).toMatchObject({ name: 'Now' });
  // The first one leaves at once, and the rest go together. Each is asked
  // for until nothing is left.
  expect(f.catchUps[0]).toEqual([spaces[0]!.id]);
  expect(f.catchUps.at(-1)).toHaveLength(3);
  expect(f.catchUps.length).toBeLessThanOrEqual(4);
});

it('asks again when the role changes while an answer is on its way', async () => {
  const space = buildSpace(5);
  space.change(900, 'Now', joined);
  f.add(space);
  let changed = false;
  f.onAnswer(() => {
    if (changed || f.catchUps.length < 2) return;
    changed = true;
    space.change(901, 'Now', { owner: 'admin', member: 'admin' });
    f.service.fetch(space.id);
  });
  f.service.fetch(space.id);
  await f.idle();
  expect(changed).toBe(true);
  expect(await f.read(space.id)).toMatchObject({
    collaborators: { member: 'admin' },
  });
});

it.each(['membership', 'request'])(
  'writes nothing once the %s has ended',
  async (what) => {
    const space = buildSpace(5);
    space.change(900, 'Now', joined);
    f.add(space);
    f.onAnswer(() => {
      if (what === 'membership') f.access.delete(space.id);
      else void f.service.invalidate(space.id);
    });
    f.service.fetch(space.id);
    await f.idle();
    expect(await f.read(space.id)).toBeUndefined();
  }
);

it('lets whoever removes a space wait for what is being written', async () => {
  const space = buildSpace(5);
  space.change(900, 'Now', joined);
  f.add(space);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const apply = f.nodes.syncServerNodeUpdate.bind(f.nodes);
  await apply(space.updates[0]!);
  const applying = vi
    .spyOn(f.nodes, 'syncServerNodeUpdate')
    .mockImplementationOnce(async (update) => {
      await held;
      await apply(update);
    });
  f.service.fetch(space.id);
  await vi.waitFor(() => expect(applying).toHaveBeenCalled());
  let ended = false;
  const invalidated = f.service.invalidate(space.id).then(() => {
    ended = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(ended).toBe(false);
  release();
  await invalidated;
  expect(ended).toBe(true);
});

it('leaves the space to the stream on a server without this request', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const space = buildSpace(5);
  f.add(space);
  f.server.failure = { response: { status: 404 } };
  f.service.fetch(space.id);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.catchUps).toHaveLength(1);
  await f.nodes.syncServerNodeUpdate(space.updates[0]!);
  expect(await f.read(space.id)).toMatchObject({ name: 'Before' });
});

it('asks again after no answer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const space = buildSpace(5);
  space.change(900, 'Now', joined);
  f.add(space);
  f.server.failure = new Error('offline');
  f.service.fetch(space.id);
  await vi.advanceTimersByTimeAsync(900);
  expect(f.catchUps).toHaveLength(1);
  f.server.failure = undefined;
  await vi.advanceTimersByTimeAsync(200);
  vi.useRealTimers();
  await f.idle();
  expect(await f.read(space.id)).toMatchObject({ name: 'Now' });
});

it('asks again only for the space that could not be stored', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const spaces = [5, 6, 7].map(buildSpace);
  const [, refused, stored] = spaces as [Space, Space, Space];
  f.add(...spaces);
  await sql
    .raw(
      `CREATE TEMP TRIGGER refuse_space BEFORE INSERT ON nodes
       WHEN NEW.id = '${refused.id}'
       BEGIN SELECT RAISE(ABORT, 'refused'); END`
    )
    .execute(f.database);
  // The first one leaves alone, and the other two go together.
  for (const { id } of spaces) f.service.fetch(id);
  await vi.advanceTimersByTimeAsync(900);
  expect(await f.read(refused.id)).toBeUndefined();
  expect(await f.read(stored.id)).toMatchObject({ name: 'Before' });

  await sql`DROP TRIGGER refuse_space`.execute(f.database);
  f.catchUps.length = 0;
  await vi.advanceTimersByTimeAsync(200);
  vi.useRealTimers();
  await f.idle();
  expect(await f.read(refused.id)).toMatchObject({ name: 'Before' });
  expect(new Set(f.catchUps.flat())).toEqual(new Set([refused.id]));
});
