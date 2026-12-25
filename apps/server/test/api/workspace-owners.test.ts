import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  UserStatus,
  usersCreateOutputSchema,
  type WorkspaceRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();

beforeAll(async () => {
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const setup = async (...roles: WorkspaceRole[]) => {
  const accounts = await Promise.all(roles.map(() => createAccount()));
  const workspace = await createWorkspace({ createdBy: accounts[0]!.id });
  const members = await Promise.all(
    accounts.map(async (account, index) => {
      const [user, device] = await Promise.all([
        createUser({
          workspaceId: workspace.id,
          account,
          role: roles[index]!,
          status:
            roles[index] === 'none' ? UserStatus.Removed : UserStatus.Active,
        }),
        createDevice({ accountId: account.id }),
      ]);
      return { id: user.id, headers: buildAuthHeader(device.token) };
    })
  );
  const url = `/client/v1/workspaces/${workspace.id}`;
  return {
    workspace,
    members,
    url,
    change: (actor: number, target: number, role: WorkspaceRole) =>
      app.inject({
        method: 'PATCH',
        url: `${url}/users/${members[target]!.id}/role`,
        headers: members[actor]!.headers,
        payload: { role },
      }),
    roles: async () => {
      const rows = await database
        .selectFrom('users')
        .select(['id', 'role'])
        .where('workspace_id', '=', workspace.id)
        .execute();
      return members.map(({ id }) => rows.find((row) => row.id === id)?.role);
    },
  };
};

it('lets an owner hand the workspace over to another owner', async () => {
  const { change, members, roles, url } = await setup('owner', 'collaborator');

  const made = await change(0, 1, 'owner');
  expect(made.statusCode).toBe(200);
  expect(made.json()).toMatchObject({ role: 'owner' });
  expect(await roles()).toEqual(['owner', 'owner']);

  // Nobody steps down alone; the other owner does it.
  const alone = await change(0, 0, 'collaborator');
  expect(alone.statusCode).toBe(403);
  expect(alone.json().message).toBe(
    'You cannot change your own role. Ask an owner to change it.'
  );
  expect((await change(1, 0, 'none')).statusCode).toBe(200);
  expect(await roles()).toEqual(['none', 'owner']);

  // The new owner has what only an owner has.
  const renamed = await app.inject({
    method: 'PATCH',
    url,
    headers: members[1]!.headers,
    payload: { name: 'Handed over' },
  });
  expect(renamed.statusCode).toBe(200);
});

it('lets only an owner choose owners and admins or change them', async () => {
  const { change, roles } = await setup(
    'admin',
    'owner',
    'admin',
    'collaborator',
    'none'
  );
  const before = await roles();
  for (const [target, role] of [
    [3, 'owner'],
    [3, 'admin'],
    [4, 'owner'],
    [1, 'admin'],
    [1, 'none'],
    [2, 'guest'],
    [2, 'owner'],
  ] as const) {
    const response = await change(0, target, role);
    expect(response.statusCode).toBe(403);
    expect(response.json().message).toBe(
      'Only an owner can choose owners and admins or change their roles.'
    );
  }
  expect((await change(0, 0, 'owner')).statusCode).toBe(403);
  expect((await change(3, 4, 'owner')).statusCode).toBe(403);
  expect((await change(3, 3, 'owner')).statusCode).toBe(403);
  expect(await roles()).toEqual(before);

  expect((await change(0, 3, 'guest')).statusCode).toBe(200);
  expect((await change(0, 4, 'collaborator')).statusCode).toBe(200);
});

it.each(['collaborator', 'none'] as const)(
  'keeps an owner when two owners make each other %s at once',
  async (role) => {
    const { change, members, roles } = await setup('owner', 'owner');

    let requests!: ReturnType<typeof change>[];
    // Hold both rows until each request has passed its first check and waits.
    await database.transaction().execute(async (tx) => {
      await tx
        .selectFrom('users')
        .select('id')
        .where(
          'id',
          'in',
          members.map(({ id }) => id)
        )
        .forUpdate()
        .execute();
      // Started here: a request made with inject only runs once awaited.
      requests = [change(0, 1, role), change(1, 0, role)].map((request) =>
        Promise.resolve(request)
      ) as never;
      await expect
        .poll(
          async () =>
            (
              await sql<{ count: string }>`
                SELECT count(*) AS count FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'
              `.execute(database)
            ).rows[0]!.count
        )
        .toBe('2');
    });

    const responses = await Promise.all(requests);
    expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([
      200, 403,
    ]);
    expect((await roles()).filter((left) => left === 'owner')).toHaveLength(1);
  }
);

it('keeps a personal workspace to its one owner', async () => {
  const { change, members, roles, url, workspace } = await setup(
    'owner',
    'collaborator'
  );
  await database
    .updateTable('workspaces')
    .set({ kind: 'personal' })
    .where('id', '=', workspace.id)
    .execute();

  const made = await change(0, 1, 'owner');
  expect(made.statusCode).toBe(403);
  expect(made.json().message).toBe(
    'A personal workspace can only have one owner.'
  );
  const invited = await app.inject({
    method: 'POST',
    url: `${url}/users`,
    headers: members[0]!.headers,
    payload: { users: [{ email: 'personal@example.com', role: 'owner' }] },
  });
  expect(usersCreateOutputSchema.parse(invited.json()).users).toEqual([]);
  expect((await change(0, 1, 'admin')).statusCode).toBe(200);
  expect(await roles()).toEqual(['owner', 'admin']);
});

it('lets only an owner invite owners and admins', async () => {
  const { members, url, workspace } = await setup('owner', 'admin');
  const addJob = vi.spyOn(jobService, 'addJob').mockResolvedValue();
  const invite = async (actor: number) => {
    const response = await app.inject({
      method: 'POST',
      url: `${url}/users`,
      headers: members[actor]!.headers,
      payload: {
        users: (['owner', 'admin', 'guest'] as const).map((role) => ({
          email: `${role}-${actor}-${workspace.id}@example.com`,
          role,
        })),
      },
    });
    expect(response.statusCode).toBe(200);
    const { users, errors } = usersCreateOutputSchema.parse(response.json());
    return [users.map(({ role }) => role), errors.map(({ error }) => error)];
  };
  const refused = 'Only an owner can invite someone as an owner or admin.';

  expect(await invite(1)).toEqual([['guest'], [refused, refused]]);
  expect(await invite(0)).toEqual([['owner', 'admin', 'guest'], []]);
  addJob.mockRestore();
});
