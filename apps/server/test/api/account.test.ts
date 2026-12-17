import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiErrorCode, ApiHeader, UserStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const CLIENT_PLATFORM = 'test-platform';
const CLIENT_VERSION = '1.2.3';
const CLIENT_TYPE = 'web';
const CLIENT_IP = '203.0.113.10';

const app = buildTestApp();

beforeAll(async () => {
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('POST /client/v1/accounts/sync', () => {
  it('returns only active workspaces and updates device metadata', async () => {
    const account = await createAccount({
      email: 'sync@example.com',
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

    const hiddenWorkspace = await createWorkspace({
      createdBy: account.id,
      name: 'Hidden Workspace',
    });

    await createUser({
      workspaceId: hiddenWorkspace.id,
      account,
      role: 'none',
    });

    const removedWorkspace = await createWorkspace({
      createdBy: account.id,
      name: 'Removed Workspace',
    });

    await createUser({
      workspaceId: removedWorkspace.id,
      account,
      role: 'collaborator',
      status: UserStatus.Removed,
    });

    const { device, token } = await createDevice({ accountId: account.id });

    const response = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/sync',
      headers: {
        ...buildAuthHeader(token),
        [ApiHeader.ClientPlatform]: CLIENT_PLATFORM,
        [ApiHeader.ClientVersion]: CLIENT_VERSION,
        [ApiHeader.ClientType]: CLIENT_TYPE,
        'x-forwarded-for': CLIENT_IP,
      },
    });

    expect(response.statusCode).toBe(200);

    const body = response.json() as {
      account: { id: string };
      workspaces: { id: string }[];
    };

    expect(body.account.id).toBe(account.id);
    expect(body.workspaces).toHaveLength(1);
    expect(body.workspaces[0]?.id).toBe(workspace.id);

    const updatedDevice = await database
      .selectFrom('devices')
      .selectAll()
      .where('id', '=', device.id)
      .executeTakeFirst();

    expect(updatedDevice?.synced_at).not.toBeNull();
    expect(updatedDevice?.platform).toBe(CLIENT_PLATFORM);
    expect(updatedDevice?.version).toBe(CLIENT_VERSION);
    expect(updatedDevice?.ip).toBe(CLIENT_IP);
  });
});

describe('PATCH /client/v1/accounts/me/password', () => {
  const url = '/client/v1/accounts/me/password';
  const currentPassword = 'CurrentPassword123!';
  const newPassword = 'ChangedPassword123!';

  it('requires sign-in and the current password, then accepts the new password without email', async () => {
    const account = await createAccount({ password: currentPassword });
    const { token } = await createDevice({ accountId: account.id });
    const payload = { currentPassword, newPassword };
    const change = (headers: Record<string, string>, body = payload) =>
      app.inject({ method: 'PATCH', url, headers, payload: body });
    const login = (password: string) =>
      app.inject({
        method: 'POST',
        url: '/client/v1/auth/email/login',
        payload: { email: account.email, password },
      });

    expect((await change({})).statusCode).toBe(401);
    const headers = buildAuthHeader(token);
    const wrongPassword = await change(headers, {
      ...payload,
      currentPassword: 'WrongPassword123!',
    });
    expect(wrongPassword.statusCode).toBe(400);
    expect(wrongPassword.json().code).toBe('current_password_incorrect');
    expect(
      (await change(headers, { ...payload, newPassword: 'weak' })).statusCode
    ).toBe(400);
    expect((await login(currentPassword)).statusCode).toBe(200);

    const response = await change(headers);
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect((await login(currentPassword)).statusCode).toBe(400);
    const newLogin = await login(newPassword);
    expect(newLogin.statusCode).toBe(200);
    expect(newLogin.json().account.id).toBe(account.id);
  });

  it('keeps the current device and expires only other sessions for the same account', async () => {
    const account = await createAccount({ password: currentPassword });
    const current = await createDevice({ accountId: account.id });
    const otherDevice = await createDevice({ accountId: account.id });
    const unrelatedAccount = await createAccount();
    const unrelated = await createDevice({ accountId: unrelatedAccount.id });
    const expiredDevices: string[] = [];
    const subscription = eventBus.subscribe((event) => {
      if (
        event.type === 'device.deleted' &&
        event.reason === 'password-change'
      ) {
        expiredDevices.push(event.deviceId);
      }
    });
    const sync = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/client/v1/accounts/sync',
        headers: buildAuthHeader(token),
      });

    try {
      const response = await app.inject({
        method: 'PATCH',
        url,
        headers: buildAuthHeader(current.token),
        payload: { currentPassword, newPassword },
      });

      expect(response.statusCode).toBe(204);
      expect(expiredDevices).toEqual([otherDevice.device.id]);
      expect((await sync(current.token)).statusCode).toBe(200);
      const expired = await sync(otherDevice.token);
      expect(expired.statusCode).toBe(401);
      expect(expired.json().code).toBe(ApiErrorCode.SessionExpired);
      expect((await sync(unrelated.token)).statusCode).toBe(200);
    } finally {
      eventBus.unsubscribe(subscription);
    }
  });

  it('rejects setting a password on a passwordless account', async () => {
    const account = await createAccount();
    await database
      .updateTable('accounts')
      .set({ password: null })
      .where('id', '=', account.id)
      .execute();
    const { token } = await createDevice({ accountId: account.id });

    const response = await app.inject({
      method: 'PATCH',
      url,
      headers: buildAuthHeader(token),
      payload: { currentPassword, newPassword },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('password_not_set');
  });

  it('only accepts one change when two requests use the same current password', async () => {
    const account = await createAccount({ password: currentPassword });
    const { token } = await createDevice({ accountId: account.id });
    const change = (password: string) =>
      app.inject({
        method: 'PATCH',
        url,
        headers: buildAuthHeader(token),
        payload: { currentPassword, newPassword: password },
      });

    const results = await Promise.all([
      change(newPassword),
      change('OtherPassword123!'),
    ]);
    expect(
      results.filter((response) => response.statusCode === 204)
    ).toHaveLength(1);
    expect(
      results.filter((response) => [400, 409].includes(response.statusCode))
    ).toHaveLength(1);
  });
});
