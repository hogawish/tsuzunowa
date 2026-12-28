import { randomUUID } from 'node:crypto';

import ky from 'ky';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AccountStatus, ApiErrorCode } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { fetchOtp } from '@colanode/server/lib/otps';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const original = {
  email: config.email,
  verificationType: config.account.verificationType,
  google: config.account.google,
};
const jobs = vi.spyOn(jobService, 'addJob');
const googlePost = vi.spyOn(ky, 'post');
const googleGet = vi.spyOn(ky, 'get');

const setEmail = (enabled: boolean) => {
  config.email = enabled
    ? {
        enabled,
        from: { email: 'no-reply@example.com', name: 'Test' },
        provider: {
          type: 'smtp',
          host: 'localhost',
          port: 587,
          secure: false,
          auth: { user: 'test', password: 'test' },
        },
      }
    : { enabled };
};

beforeEach(() => {
  jobs.mockReset().mockResolvedValue(undefined);
  setEmail(true);
  config.account.google = {
    enabled: true,
    clientId: 'dummy-client',
    clientSecret: 'dummy-secret',
  };
});
afterEach(() => {
  config.email = original.email;
  config.account.verificationType = original.verificationType;
  config.account.google = original.google;
});
afterAll(async () => {
  jobs.mockRestore();
  googlePost.mockRestore();
  googleGet.mockRestore();
  await app.close();
});

const post = (url: string, payload: object) =>
  app.inject({ method: 'POST', url: '/client/v1/auth/' + url, payload });
const register = (email: string, password: string, name = 'Chosen Name') =>
  post('email/register', { email, name, password });
const login = (email: string, password: string) =>
  post('email/login', { email, password });
const verify = async (id: string) =>
  post('email/verify', { id, otp: (await fetchOtp(id))!.otp });
const googleLogin = (email: string, verified = true) => {
  googlePost.mockReturnValue({
    json: async () => ({ access_token: 'synthetic-token' }),
  } as never);
  googleGet.mockReturnValue({
    json: async () => ({
      id: 'google-' + email,
      email,
      name: 'Google Name',
      verified_email: verified,
    }),
  } as never);
  return post('google/login', { code: 'test-code' });
};
const readAccount = (id: string) =>
  database
    .selectFrom('accounts')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
const readDevices = (accountId: string) =>
  database
    .selectFrom('devices')
    .select('id')
    .where('account_id', '=', accountId)
    .execute();
const invite = async () => {
  const owner = await createAccount();
  const account = await createAccount({
    email: `invited-${randomUUID()}@example.com`,
    status: AccountStatus.Pending,
  });
  // Invitations have no password until somebody registers.
  await database
    .updateTable('accounts')
    .set({ password: null })
    .where('id', '=', account.id)
    .execute();
  const workspace = await createWorkspace({ createdBy: owner.id });
  await createUser({
    workspaceId: workspace.id,
    account,
    role: 'collaborator',
  });
  return { account, workspace };
};

it.each(['automatic', 'email'] as const)(
  'gives an invited account to whoever enters the emailed code in %s mode',
  async (mode) => {
    config.account.verificationType = mode;
    const { account, workspace } = await invite();

    const first = await register(account.email, 'First123!', 'First Name');
    expect(first.statusCode).toBe(200);
    expect(first.json().type).toBe('verify');
    expect(await readAccount(account.id)).toMatchObject({
      status: AccountStatus.Pending,
      password: null,
      name: account.name,
    });
    expect((await login(account.email, 'First123!')).statusCode).toBe(400);

    // An unfinished registration does not stop the invited person.
    const second = await register(account.email, 'Second123!');
    expect(second.json().type).toBe('verify');
    const verified = await verify(second.json().id);
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({
      type: 'success',
      account: { id: account.id, name: 'Chosen Name' },
      workspaces: [{ id: workspace.id }],
    });
    expect((await login(account.email, 'First123!')).statusCode).toBe(400);
    expect((await login(account.email, 'Second123!')).json().type).toBe(
      'success'
    );
    expect(
      await database
        .selectFrom('users')
        .select('name')
        .where('account_id', '=', account.id)
        .executeTakeFirstOrThrow()
    ).toEqual({ name: 'Chosen Name' });
  }
);

it('activates the password entered by the person who confirmed the address', async () => {
  config.account.verificationType = 'email';
  const email = `new-${randomUUID()}@example.com`;
  expect((await register(email, 'First123!')).json().type).toBe('verify');
  const second = await login(email, 'Second123!');
  expect(second.json().type).toBe('verify');
  expect((await verify(second.json().id)).statusCode).toBe(200);
  expect((await login(email, 'First123!')).statusCode).toBe(400);
  expect((await login(email, 'Second123!')).json().type).toBe('success');
});

it('keeps manual registration of invited accounts waiting for approval', async () => {
  config.account.verificationType = 'manual';
  const { account } = await invite();
  const response = await register(account.email, 'First123!');
  expect(response.json().code).toBe(ApiErrorCode.AccountPendingVerification);
  expect((await readAccount(account.id)).status).toBe(AccountStatus.Unverified);
});

it.each(['automatic', 'email', 'manual'] as const)(
  'removes an unconfirmed password and its devices on the first Google sign-in in %s mode',
  async (mode) => {
    config.account.verificationType = mode;
    const account = await createAccount({ password: 'First123!' });
    const { device } = await createDevice({ accountId: account.id });

    expect((await googleLogin(account.email, false)).statusCode).toBe(400);
    expect((await readAccount(account.id)).password).not.toBeNull();

    const response = await googleLogin(account.email);
    expect(response.statusCode).toBe(200);
    expect(response.json().account.id).toBe(account.id);
    expect((await readAccount(account.id)).password).toBeNull();
    const devices = await readDevices(account.id);
    expect(devices).toEqual([{ id: response.json().deviceId }]);
    expect(devices[0]!.id).not.toBe(device.id);
    expect((await login(account.email, 'First123!')).statusCode).toBe(400);

    // Later Google sign-ins leave the account alone.
    expect((await googleLogin(account.email)).statusCode).toBe(200);
    expect(await readDevices(account.id)).toHaveLength(2);
  }
);

it('keeps a password confirmed by email when Google sign-in is added', async () => {
  config.account.verificationType = 'email';
  const { account } = await invite();
  const registered = await register(account.email, 'First123!');
  expect((await verify(registered.json().id)).statusCode).toBe(200);
  expect((await googleLogin(account.email)).statusCode).toBe(200);
  expect(await readDevices(account.id)).toHaveLength(2);
  expect((await login(account.email, 'First123!')).json().type).toBe('success');

  const other = await createAccount({ password: 'First123!' });
  const reset = await post('email/password-reset/init', { email: other.email });
  const { id } = reset.json();
  const completed = await post('email/password-reset/complete', {
    id,
    otp: (await fetchOtp(id))!.otp,
    password: 'Second123!',
  });
  expect(completed.statusCode).toBe(200);
  expect((await googleLogin(other.email)).statusCode).toBe(200);
  expect((await login(other.email, 'Second123!')).json().type).toBe('success');
});

it('keeps the password of an account an operator approved', async () => {
  config.account.verificationType = 'manual';
  const operator = await createAccount();
  const account = await createAccount({ password: 'First123!' });
  await database
    .insertInto('account_approval_audit')
    .values({
      target_account_id: account.id,
      approved_by: operator.id,
      approved_at: new Date(),
    })
    .execute();
  expect((await googleLogin(account.email)).statusCode).toBe(200);
  expect((await login(account.email, 'First123!')).json().type).toBe('success');
});

it('lets an invited person join through Google', async () => {
  config.account.verificationType = 'automatic';
  setEmail(false);
  const { account, workspace } = await invite();
  expect((await googleLogin(account.email, false)).statusCode).toBe(400);
  expect((await readAccount(account.id)).status).toBe(AccountStatus.Pending);
  const response = await googleLogin(account.email);
  expect(response.statusCode).toBe(200);
  expect(response.json().workspaces).toMatchObject([{ id: workspace.id }]);
});
