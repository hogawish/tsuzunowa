import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AccountStatus, ApiErrorCode, ApiHeader } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import { buildTestApp } from '../helpers/app';
import {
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

describe('POST /client/v1/auth/email/login', () => {
  it('returns EmailOrPasswordIncorrect for unknown email', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/client/v1/auth/email/login',
      payload: {
        email: 'missing@example.com',
        password: 'nope',
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: ApiErrorCode.EmailOrPasswordIncorrect,
    });
  });
});

describe('Invited member display names', () => {
  it('claims an invitation once and updates all memberships without changing custom names or roles', async () => {
    const owner = await createAccount();
    const invitation = await createAccount({
      email: 'pending-name@example.com',
      name: 'Pending Name',
      status: AccountStatus.Pending,
    });
    const workspaces = await Promise.all([
      createWorkspace({ createdBy: owner.id }),
      createWorkspace({ createdBy: owner.id }),
    ]);
    const first = await createUser({
      workspaceId: workspaces[0]!.id, account: invitation, role: 'collaborator',
    });
    const second = await createUser({
      workspaceId: workspaces[1]!.id, account: invitation, role: 'guest',
    });
    await database.updateTable('users').set({ custom_name: 'Workspace alias' })
      .where('id', '=', second.id).execute();
    const updated = new Set<string>();
    const subscription = eventBus.subscribe((event) => {
      if (event.type === 'user.updated' && event.accountId === invitation.id)
        updated.add(event.userId);
    });
    try {
      const responses = await Promise.all(
        ['Chosen Name', 'Other Name'].map((name) => app.inject({
          method: 'POST',
          url: '/client/v1/auth/email/register',
          payload: { email: invitation.email, name, password: 'ValidPass123!' },
        }))
      );
      expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 400]);
      const success = responses.find((response) => response.statusCode === 200)!.json();
      const rejected = responses.find((response) => response.statusCode === 400)!.json();
      expect(success.account.id).toBe(invitation.id);
      expect(rejected.code).toBe(ApiErrorCode.EmailAlreadyExists);
      const members = await database.selectFrom('users').selectAll()
        .where('account_id', '=', invitation.id).execute();
      expect(members).toHaveLength(2);
      expect(members.find(({ id }) => id === first.id)).toMatchObject({
        name: success.account.name, role: 'collaborator', custom_name: null,
      });
      expect(members.find(({ id }) => id === second.id)).toMatchObject({
        name: success.account.name, role: 'guest', custom_name: 'Workspace alias',
      });
      expect(updated).toEqual(new Set([first.id, second.id]));
    } finally {
      eventBus.unsubscribe(subscription);
    }
  });

  it('repairs a membership left with a stale invitation name on successful login', async () => {
    const account = await createAccount({
      email: 'registered-name@example.com',
      name: 'Registered Name',
      password: 'ValidPass123!',
    });
    const workspace = await createWorkspace({ createdBy: account.id });
    const member = await createUser({ workspaceId: workspace.id, account, role: 'owner' });
    await database.updateTable('users').set({ name: 'Registered', custom_name: 'Custom' })
      .where('id', '=', member.id).execute();
    const response = await app.inject({
      method: 'POST',
      url: '/client/v1/auth/email/login',
      payload: { email: account.email, password: 'ValidPass123!' },
    });
    expect(response.statusCode).toBe(200);
    expect(await database.selectFrom('users').selectAll()
      .where('id', '=', member.id).executeTakeFirst()).toMatchObject({
      name: 'Registered Name', custom_name: 'Custom', role: 'owner',
    });
  });
});

describe('token lifecycle', () => {
  it('creates a device on login and deletes it on logout', async () => {
    const account = await createAccount({
      email: 'login-user@example.com',
      password: 'Password123!',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
    });

    await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });

    const buildVersion = 'ci-' + 'a'.repeat(40);
    const loginResponse = await app.inject({
      method: 'POST',
      url: '/client/v1/auth/email/login',
      headers: { [ApiHeader.ClientVersion]: buildVersion },
      payload: {
        email: account.email,
        password: 'Password123!',
      },
    });

    expect(loginResponse.statusCode).toBe(200);
    const loginBody = loginResponse.json();
    expect(loginBody).toMatchObject({
      type: 'success',
      account: { id: account.id },
    });

    const deviceId = loginBody.deviceId as string;
    const token = loginBody.token as string;

    const device = await database
      .selectFrom('devices')
      .selectAll()
      .where('id', '=', deviceId)
      .executeTakeFirst();

    expect(device?.version).toBe(buildVersion);

    const nextBuildVersion = 'ci-' + 'b'.repeat(40);
    const syncResponse = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/sync',
      headers: {
        authorization: `Bearer ${token}`,
        [ApiHeader.ClientVersion]: nextBuildVersion,
      },
    });
    expect(syncResponse.statusCode).toBe(200);
    const syncedDevice = await database
      .selectFrom('devices')
      .select('version')
      .where('id', '=', deviceId)
      .executeTakeFirst();
    expect(syncedDevice?.version).toBe(nextBuildVersion);

    const oversized = 'x'.repeat(300);
    const boundedResponse = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/sync',
      headers: {
        authorization: `Bearer ${token}`,
        [ApiHeader.ClientVersion]: oversized,
        [ApiHeader.ClientPlatform]: oversized,
      },
    });
    expect(boundedResponse.statusCode).toBe(200);
    const boundedDevice = await database
      .selectFrom('devices')
      .select(['version', 'platform'])
      .where('id', '=', deviceId)
      .executeTakeFirst();
    expect(boundedDevice?.version).toBe('x'.repeat(252) + '...');
    expect(boundedDevice?.platform).toBe('x'.repeat(252) + '...');

    const logoutResponse = await app.inject({
      method: 'DELETE',
      url: '/client/v1/auth/logout',
      headers: {
        authorization: `Bearer ${token}`,
      },
    });

    expect(logoutResponse.statusCode).toBe(200);

    const deletedDevice = await database
      .selectFrom('devices')
      .selectAll()
      .where('id', '=', deviceId)
      .executeTakeFirst();

    expect(deletedDevice).toBeUndefined();

    const logoutBody = logoutResponse.json();
    expect(logoutBody).toMatchObject({});
  });

  it('rejects logout without a token', async () => {
    const logoutResponse = await app.inject({
      method: 'DELETE',
      url: '/client/v1/auth/logout',
    });

    expect(logoutResponse.statusCode).toBe(401);
    expect(logoutResponse.json()).toMatchObject({
      code: ApiErrorCode.TokenMissing,
    });
  });
});
