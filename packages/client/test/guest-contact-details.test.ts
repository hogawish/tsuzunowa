// Added in the Tsuzunowa fork.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  UserStatus,
  type SynchronizerInputMessage,
  type SyncUserData,
  type WorkspaceRole,
} from '@colanode/core';

import type { WorkspaceDatabaseSchema } from '../src/databases/workspace';
import { createUsersTable } from '../src/databases/workspace/migrations/00001-create-users-table';
import { createCursorsTable } from '../src/databases/workspace/migrations/00015-create-cursors-table';
import { eventBus } from '../src/lib/event-bus';
import { SyncService } from '../src/services/workspaces/sync-service';
import { UserService } from '../src/services/workspaces/user-service';
import type { WorkspaceService } from '../src/services/workspaces/workspace-service';
import type { Event } from '../src/types/events';

const person = (id: string, revision: string): SyncUserData => ({
  id,
  workspaceId: 'workspace',
  email: `${id}@example.com`,
  name: id === 'unnamed' ? 'unnamed@example.com' : `Name of ${id}`,
  avatar: null,
  role: id === 'self' ? 'guest' : 'collaborator',
  customName: null,
  customAvatar: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: null,
  revision,
  status: UserStatus.Active,
});
const directory = [
  person('self', '1'),
  person('friend', '2'),
  person('unnamed', '3'),
];

let db: Kysely<WorkspaceDatabaseSchema>;
let workspace: { role: WorkspaceRole; users: UserService };
let sync: SyncService;
let events: Event[];
let subscription: string;
let requests: SynchronizerInputMessage[];

const stored = async () =>
  Object.fromEntries(
    (
      await db.selectFrom('users').select(['id', 'email', 'name']).execute()
    ).map(({ id, email, name }) => [id, [email, name]])
  );
const everything = {
  self: ['self@example.com', 'Name of self'],
  friend: ['friend@example.com', 'Name of friend'],
  unnamed: ['unnamed@example.com', 'unnamed@example.com'],
};
const withoutAddresses = {
  self: ['self@example.com', 'Name of self'],
  friend: ['', 'Name of friend'],
  unnamed: ['', 'unnamed'],
};

const answer = (request: SynchronizerInputMessage, items: SyncUserData[]) =>
  eventBus.publish({
    type: 'account.connection.message.received',
    accountId: 'account',
    message: {
      type: 'synchronizer.output',
      userId: 'self',
      id: request.id,
      items: items.map((data) => ({ cursor: data.revision, data })),
    },
  });

beforeEach(async () => {
  const sqlite = new DatabaseSync(':memory:');
  db = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (values) => statement.run(...(values as SQLInputValue[])),
            all: (values) => statement.all(...(values as SQLInputValue[])),
            iterate: (values) =>
              statement.iterate(...(values as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  await createUsersTable.up(db);
  await createCursorsTable.up(db);
  requests = [];
  const services = {
    role: 'collaborator' as WorkspaceRole,
    workspaceId: 'workspace',
    userId: 'self',
    accountId: 'account',
    workspace: { name: 'Workspace' },
    database: db,
    account: {
      id: 'account',
      app: {
        database: {
          selectFrom: () => ({
            select: () => {
              throw new Error('no roots');
            },
          }),
        },
      },
      socket: {
        isConnected: () => true,
        send: (message: SynchronizerInputMessage) => {
          if (message.input?.type === 'users') requests.push(message);
          return true;
        },
      },
    },
    collaborations: {
      syncServerCollaboration: () => {},
      getActiveCollaborations: () => [],
    },
    nodes: {
      syncServerNodeUpdate: () => {},
      syncServerNodeDelete: () => {},
      restoreMissedDeletions: async () => {},
    },
    nodeInteractions: { syncServerNodeInteraction: () => {} },
    nodeReactions: { syncServerNodeReaction: () => {} },
    documents: { syncServerDocumentUpdate: () => {} },
  };
  workspace = Object.assign(services, {
    users: new UserService(services as unknown as WorkspaceService),
  });
  sync = new SyncService(workspace as unknown as WorkspaceService);
  events = [];
  subscription = eventBus.subscribe((event) => {
    if (event.type === 'user.updated') events.push(event);
  });
});

afterEach(async () => {
  sync.destroy();
  eventBus.unsubscribe(subscription);
  await db.destroy();
});

const receiveAll = async () => {
  await sync.init();
  answer(requests.at(-1)!, directory);
  await vi.waitFor(async () => expect(requests.at(-1)!.cursor).toBe('3'));
};

it('removes the addresses an earlier version stored for a guest', async () => {
  for (const user of directory) await workspace.users.syncServerUser(user);
  expect(await stored()).toEqual(everything);

  workspace.role = 'guest';
  await sync.applyRole();

  expect(await stored()).toEqual(withoutAddresses);
  // What is on the screen follows without a reload.
  expect(
    events.map((event) => event.type === 'user.updated' && event.user.email)
  ).toEqual(['', '']);
  await sync.applyRole();
  expect(events).toHaveLength(2);
});

it('stores no address for a guest, even one the server still sends', async () => {
  workspace.role = 'guest';
  await receiveAll();
  expect(await stored()).toEqual(withoutAddresses);
});

it('keeps every address of a member', async () => {
  await receiveAll();
  await sync.applyRole();
  expect(await stored()).toEqual(everything);
  expect(events).toEqual([]);
});

it('takes the addresses away when a member becomes a guest', async () => {
  await receiveAll();
  const asMember = requests.at(-1)!;

  workspace.role = 'guest';
  await sync.applyRole();
  expect(await stored()).toEqual(withoutAddresses);

  // An answer that was on its way when the role changed.
  answer(asMember, [person('late', '4')]);
  const asGuest = requests.at(-1)!;
  expect(asGuest.id).not.toBe(asMember.id);
  answer(asGuest, [{ ...person('late', '4'), email: '' }]);
  await vi.waitFor(async () => expect(await stored()).toHaveProperty('late'));
  expect((await stored()).late).toEqual(['', 'Name of late']);
});

it('reads the addresses again when a guest becomes a member', async () => {
  // A position from the time before, when this person was a member.
  await receiveAll();
  workspace.role = 'guest';
  await sync.applyRole();
  const asGuest = requests.at(-1)!;

  workspace.role = 'collaborator';
  await sync.applyRole();
  const asMember = requests.at(-1)!;
  expect(asMember.id).not.toBe(asGuest.id);
  expect(asMember.cursor).toBe('0');
  answer(asMember, directory);
  await vi.waitFor(async () => expect(await stored()).toEqual(everything));
});

it('fills in at the next start what is still missing for a member', async () => {
  for (const user of directory)
    await workspace.users.syncServerUser({ ...user, email: '' });
  await db
    .insertInto('cursors')
    .values({ key: 'users', value: '3', created_at: '2026-01-01' })
    .execute();
  await sync.init();
  expect(requests.at(-1)!.cursor).toBe('0');
  answer(requests.at(-1)!, directory);
  await vi.waitFor(async () => expect(await stored()).toEqual(everything));
});

it('does not start again after the workspace was closed', async () => {
  await receiveAll();
  const count = requests.length;
  sync.destroy();
  workspace.role = 'guest';
  await sync.applyRole();
  expect(requests).toHaveLength(count);
});
