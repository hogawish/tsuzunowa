import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// The mode is global to a database. Use a separate database in the test
// container so changing it cannot affect parallel authentication tests.
await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const url = new URL(process.env.POSTGRES_URL!);
  if (url.pathname !== '/colanode_test')
    throw new Error('Expected test database');
  const name = 'verification_settings_' + process.pid;
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + name + '"');
  } finally {
    await admin.end();
  }
  url.pathname = '/' + name;
  process.env.POSTGRES_URL = url.toString();
});

import {
  AccountStatus,
  ApiErrorCode,
  generateId,
  IdType,
} from '@colanode/core';
import { database, migrate } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { saveOtp } from '@colanode/server/lib/otps';
import { jobService } from '@colanode/server/services/job-service';
import { buildTestApp } from '../helpers/app';
import { buildAuthHeader, createAccount, createDevice } from '../helpers/seed';

const app = buildTestApp();
beforeAll(async () => {
  await migrate();
});
afterAll(() => app.close());
const base = '/client/v1/accounts/server-administration/account-verification/';
const approvals =
  '/client/v1/accounts/server-administration/account-approvals/';
const password = 'ValidPassword123!';
const register = (email: string) =>
  app.inject({
    method: 'POST',
    url: '/client/v1/auth/email/register',
    payload: { email, name: 'Synthetic Registrant', password },
  });
const login = (email: string) =>
  app.inject({
    method: 'POST',
    url: '/client/v1/auth/email/login',
    payload: { email, password },
  });
const account = (email: string) =>
  database
    .selectFrom('accounts')
    .selectAll()
    .where('email', '=', email)
    .executeTakeFirstOrThrow();

it('changes verification policy persistently, authorizes operators, and applies it to real authentication routes', async () => {
  const oldOperators = config.administration.operatorAccountIds;
  const oldEmail = config.email;
  const jobs = vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  const operator = await createAccount();
  const other = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  const headers = buildAuthHeader(
    (await createDevice({ accountId: operator.id })).token
  );
  const otherHeaders = buildAuthHeader(
    (await createDevice({ accountId: other.id })).token
  );
  const get = () => app.inject({ url: base, headers });
  const set = (mode: string, expectedVersion: number, auth = headers) =>
    app.inject({
      method: 'PATCH',
      url: base,
      headers: auth,
      payload: { mode, expectedVersion },
    });
  const randomEmail = (prefix: string) =>
    prefix + '-' + generateId(IdType.Account) + '@example.com';
  try {
    const initial = (await get()).json();
    expect(initial).toMatchObject({
      mode: 'automatic',
      version: 0,
      source: 'configuration',
      emailAvailable: false,
      history: [],
    });
    expect(
      (await app.inject({ url: base, headers: otherHeaders })).statusCode
    ).toBe(403);
    expect((await set('manual', 0, otherHeaders)).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: base,
          payload: { mode: 'manual', expectedVersion: 0 },
        })
      ).statusCode
    ).toBe(401);
    expect((await set('email', 0)).statusCode).toBe(409);
    expect((await set('bogus', 0)).statusCode).toBe(400);
    expect((await set('automatic', 0)).statusCode).toBe(200);
    expect((await get()).json().history).toHaveLength(0);

    const automaticEmail = randomEmail('automatic');
    expect((await register(automaticEmail)).json().type).toBe('success');
    expect((await account(automaticEmail)).status).toBe(AccountStatus.Active);

    expect((await set('manual', 0)).json()).toEqual({
      mode: 'manual',
      version: 1,
    });
    expect(
      await database
        .selectFrom('access_history')
        .select(['before', 'after'])
        .where('kind', '=', 'verification_mode')
        .where('actor_account_id', '=', operator.id)
        .execute()
    ).toEqual([{ before: { mode: 'automatic' }, after: { mode: 'manual' } }]);
    const manualEmail = randomEmail('manual');
    expect((await register(manualEmail)).json().code).toBe(
      ApiErrorCode.AccountPendingVerification
    );
    const manualAccount = await account(manualEmail);
    expect(manualAccount.status).toBe(AccountStatus.Unverified);
    expect((await login(manualEmail)).statusCode).toBe(400);
    expect((await login(automaticEmail)).json().type).toBe('success');
    const queue = (await app.inject({ url: approvals, headers })).json();
    expect(queue.items).toContainEqual(
      expect.objectContaining({ id: manualAccount.id })
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: approvals + manualAccount.id + '/approve',
          headers,
        })
      ).statusCode
    ).toBe(200);
    expect((await login(manualEmail)).json().type).toBe('success');

    config.email = {
      enabled: true,
      from: { email: 'dummy@example.com', name: 'Dummy' },
      provider: {
        type: 'smtp',
        host: 'localhost',
        port: 1025,
        secure: false,
        auth: { user: 'dummy', password: 'dummy' },
      },
    };
    expect((await set('email', 0)).statusCode).toBe(409);
    expect((await set('email', 1)).json()).toEqual({
      mode: 'email',
      version: 2,
    });
    const emailModeEmail = randomEmail('email');
    expect((await register(emailModeEmail)).json().type).toBe('verify');
    const emailAccount = await account(emailModeEmail);
    expect(emailAccount.status).toBe(AccountStatus.Unverified);
    const otpId = generateId(IdType.OtpCode);
    await saveOtp(otpId, {
      id: otpId,
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      otp: '123456',
      attributes: { accountId: emailAccount.id, attempts: 0 },
    });
    // A code obtained before the switch cannot waive manual approval.
    expect((await set('manual', 2)).statusCode).toBe(200);
    const verify = () =>
      app.inject({
        method: 'POST',
        url: '/client/v1/auth/email/verify',
        payload: { id: otpId, otp: '123456' },
      });
    expect((await verify()).statusCode).toBe(400);
    expect((await account(emailModeEmail)).status).toBe(
      AccountStatus.Unverified
    );
    expect((await set('email', 3)).statusCode).toBe(200);
    expect((await verify()).json().type).toBe('success');
    expect((await account(emailModeEmail)).status).toBe(AccountStatus.Active);

    // Concurrent stale edits serialize; only one changes the DB and audit.
    const race = await Promise.all([set('automatic', 4), set('manual', 4)]);
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const current = (await get()).json();
    expect(current.version).toBe(5);
    expect(current.source).toBe('database');
    expect(current.history).toHaveLength(5);
    expect(
      current.history.map((event: { version: number }) => event.version)
    ).toEqual([5, 4, 3, 2, 1]);
    expect(
      current.history.every(
        (event: { actor_account_id: string }) =>
          event.actor_account_id === operator.id
      )
    ).toBe(true);
    const reopened = buildTestApp();
    try {
      expect((await reopened.inject({ url: base, headers })).json().mode).toBe(
        current.mode
      );
    } finally {
      await reopened.close();
    }
  } finally {
    config.administration.operatorAccountIds = oldOperators;
    config.email = oldEmail;
    jobs.mockRestore();
  }
});
