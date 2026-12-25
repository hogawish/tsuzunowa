import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { UserStatus, type SyncUserData, type UserOutput } from '@colanode/core';

import type { WorkspaceDatabaseSchema } from '../src/databases/workspace';
import { createUsersTable } from '../src/databases/workspace/migrations/00001-create-users-table';
import { UserListQueryHandler } from '../src/handlers/queries/users/user-list';
import { eventBus } from '../src/lib/event-bus';
import type { AppService } from '../src/services/app-service';
import { UserService } from '../src/services/workspaces/user-service';
import type { WorkspaceService } from '../src/services/workspaces/workspace-service';
import type { Event } from '../src/types/events';

let db: Kysely<WorkspaceDatabaseSchema>;
let users: UserService;
let events: Event[];
let subscription: string;

const member: UserOutput = {
  id: 'member',
  email: 'member@example.com',
  name: 'Member',
  avatar: null,
  role: 'guest',
  customName: null,
  customAvatar: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: null,
  revision: '9',
  status: UserStatus.Active,
};

const summary = () =>
  events.map((event) =>
    event.type === 'user.created' || event.type === 'user.updated'
      ? [event.type, event.user.role, event.user.name, event.workspace.userId]
      : [event.type]
  );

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
  users = new UserService({
    workspaceId: 'workspace',
    userId: 'actor',
    accountId: 'account',
    database: db,
  } as unknown as WorkspaceService);
  events = [];
  subscription = eventBus.subscribe((event) => events.push(event));
});

afterEach(async () => {
  eventBus.unsubscribe(subscription);
  await db.destroy();
});

it('says a user is new once, and changed after that', async () => {
  await users.upsert(member);
  // The answer to the person who made the change.
  await users.upsert({ ...member, role: 'admin', revision: '10' });
  // The same change arriving again, this time through the sync.
  const synced: SyncUserData = {
    ...member,
    workspaceId: 'workspace',
    avatar: null,
    customName: null,
    customAvatar: null,
    updatedAt: null,
  };
  await users.syncServerUser({ ...synced, role: 'admin', revision: '10' });
  // Changes that were made on other devices.
  await users.syncServerUser({ ...synced, name: 'Renamed', revision: '11' });
  await users.syncServerUser({
    ...synced,
    name: 'Renamed',
    role: 'none',
    status: UserStatus.Removed,
    revision: '12',
  });
  // An older answer that arrives late changes nothing.
  await users.upsert({ ...member, role: 'collaborator', revision: '10' });

  expect(summary()).toEqual([
    ['user.created', 'guest', 'Member', 'actor'],
    ['user.updated', 'admin', 'Member', 'actor'],
    ['user.updated', 'guest', 'Renamed', 'actor'],
    ['user.updated', 'none', 'Renamed', 'actor'],
  ]);
});

it('does not list a user twice when it hears of one it already has', async () => {
  await users.upsert(member);
  const handler = new UserListQueryHandler({
    getWorkspace: () => ({ database: db }),
  } as unknown as AppService);
  const input = { type: 'user.list' as const, userId: 'actor' };
  const listed = await handler.handleQuery(input);

  const created = events[0]!;
  if (created.type !== 'user.created') throw new Error('Expected a new user');
  const change = await handler.checkForChanges(
    { ...created, user: { ...created.user, role: 'admin' } },
    input,
    listed
  );

  expect(change).toEqual({
    hasChanges: true,
    result: [{ ...listed[0], role: 'admin' }],
  });
});
