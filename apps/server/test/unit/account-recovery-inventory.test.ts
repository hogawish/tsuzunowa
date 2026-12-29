import Fastify from 'fastify';
import {
  validatorCompiler,
  serializerCompiler,
} from 'fastify-type-provider-zod';
import { afterAll, expect, it, vi } from 'vitest';

import { AccountStatus, generateId, IdType, UserStatus } from '@colanode/core';
import { accountRecoveryInventoryRoutes } from '@colanode/server/api/client/routes/accounts/account-recovery-inventory';

import { db, pg } from '../helpers/notion-database';

vi.mock('@colanode/server/data/database', async () => ({
  database: (await import('../helpers/notion-database')).db,
}));
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: null,
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: { administration: { operatorAccountIds: ['operator', 'inactive'] } },
}));
vi.mock('@colanode/server/lib/agent-keys', () => ({}));

const app = Fastify();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

it('lists only case-variant accounts and their memberships for active server operators without mutating data', async () => {
  await pg.exec(`
    CREATE TABLE accounts (id text primary key, email text unique, status integer, password text, attributes jsonb);
    CREATE TABLE users (id text primary key, account_id text, workspace_id text, role text, status integer);
    CREATE TABLE server_operators (account_id text primary key);
    INSERT INTO accounts VALUES
      ('operator','operator@example.test',1,'synthetic-credential','{}'),
      ('inactive','inactive@example.test',0,null,'{}'),
      ('member','member@example.test',1,null,'{}');
  `);
  const groups = [];
  for (let i = 0; i < 21; i++) {
    const pending = generateId(IdType.Account);
    const active = generateId(IdType.Account);
    const normalizedEmail = `case${i}@example.test`;
    const groupId = pending < active ? pending : active;
    await pg.query(
      "INSERT INTO accounts VALUES ($1,$2,$3,NULL,'{}'),($4,$5,$6,'secret-password','{\"googleId\":\"secret-google-id\"}')",
      [
        pending,
        `Case${i}@example.test`,
        AccountStatus.Pending,
        active,
        normalizedEmail,
        AccountStatus.Active,
      ]
    );
    const workspaceId = generateId(IdType.Workspace);
    const pendingMembership = generateId(IdType.User);
    const activeMembership = generateId(IdType.User);
    await pg.query(
      'INSERT INTO users VALUES ($1,$2,$3,$4,$5),($6,$7,$3,$8,$9)',
      [
        pendingMembership,
        pending,
        workspaceId,
        'admin',
        UserStatus.Active,
        activeMembership,
        active,
        'collaborator',
        UserStatus.Removed,
      ]
    );
    groups.push({
      groupId,
      normalizedEmail,
      accounts: [
        {
          id: pending,
          email: `Case${i}@example.test`,
          status: AccountStatus.Pending,
          memberships: [
            {
              id: pendingMembership,
              workspaceId,
              role: 'admin',
              status: UserStatus.Active,
            },
          ],
        },
        {
          id: active,
          email: normalizedEmail,
          status: AccountStatus.Active,
          memberships: [
            {
              id: activeMembership,
              workspaceId,
              role: 'collaborator',
              status: UserStatus.Removed,
            },
          ],
        },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    });
  }
  groups.sort((a, b) => a.groupId.localeCompare(b.groupId));

  const snapshot = async () => ({
    accounts: (await pg.query('select * from accounts order by id')).rows,
    users: (await pg.query('select * from users order by id')).rows,
  });
  const before = await snapshot();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('onRequest', async (request) => {
    Object.assign(request, { account: { id: request.headers.actor } });
  });
  app.register(accountRecoveryInventoryRoutes, { prefix: '/inventory' });
  const read = (actor: string, after?: string) =>
    app.inject({
      method: 'GET',
      url: '/inventory/' + (after ? '?after=' + encodeURIComponent(after) : ''),
      headers: { actor },
    });

  expect((await read('member')).statusCode).toBe(403);
  expect((await read('inactive')).statusCode).toBe(403);
  expect((await read('operator', 'not-an-id')).statusCode).toBe(400);
  const first = await read('operator');
  expect(first.statusCode).toBe(200);
  expect(first.headers['cache-control']).toBe('private, no-store');
  const response = first.json();
  expect(response.items).toEqual(groups.slice(0, 20));
  expect(response.nextCursor).toBe(groups[19]!.groupId);
  const second = await read('operator', response.nextCursor);
  expect(second.json()).toEqual({ items: groups.slice(20), nextCursor: null });
  expect(first.body + second.body).not.toMatch(
    /secret-password|secret-google-id|synthetic-credential/
  );
  const write = await app.inject({
    method: 'POST',
    url: '/inventory/',
    headers: { actor: 'operator' },
    payload: {},
  });
  expect(write.statusCode).toBe(404);
  expect(await snapshot()).toEqual(before);
});
