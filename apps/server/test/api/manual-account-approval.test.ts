import ky from 'ky';
import { afterAll, expect, it, vi } from 'vitest';

import {
  AccountStatus,
  ApiErrorCode,
  generateId,
  IdType,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { eventBus } from '@colanode/server/lib/event-bus';
import { saveOtp } from '@colanode/server/lib/otps';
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
afterAll(() => app.close());

const login = (email: string, password: string) =>
  app.inject({
    method: 'POST',
    url: '/client/v1/auth/email/login',
    payload: { email, password },
  });
const register = (email: string, name: string, password: string) =>
  app.inject({
    method: 'POST',
    url: '/client/v1/auth/email/register',
    payload: { email, name, password },
  });
const auth = async (accountId: string) =>
  buildAuthHeader((await createDevice({ accountId })).token);
const base = '/client/v1/accounts/server-administration/account-approvals';

it('approves registered invitees once, updates all membership names, and rejects unauthorized managers', async () => {
  const invitationJobs = vi
    .spyOn(jobService, 'addJob')
    .mockResolvedValue(undefined);
  const oldVerification = config.account.verificationType;
  const oldOperators = config.administration.operatorAccountIds;
  config.account.verificationType = 'manual';
  const operator = await createAccount();
  const owner = await createAccount();
  const noOperator = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  const operatorHeaders = await auth(operator.id);
  const ownerHeaders = await auth(owner.id);
  const nonOperatorHeaders = await auth(noOperator.id);
  const email = 'manual-invite-' + generateId(IdType.Account) + '@example.com';
  const password = 'ValidPass123!';
  const first = await createWorkspace({ createdBy: owner.id });
  const second = await createWorkspace({ createdBy: owner.id });
  await createUser({ workspaceId: first.id, account: owner, role: 'owner' });
  await createUser({ workspaceId: second.id, account: owner, role: 'owner' });
  const events = new Set<string>();
  let subscribed: string | undefined;
  try {
    for (const [id, role] of [
      [first.id, 'collaborator'],
      [second.id, 'guest'],
    ]) {
      const invited = await app.inject({
        method: 'POST',
        url: '/client/v1/workspaces/' + id + '/users',
        headers: ownerHeaders,
        payload: { users: [{ email, role }] },
      });
      expect(invited.statusCode).toBe(200);
    }
    const account = await database
      .selectFrom('accounts')
      .selectAll()
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(account.status).toBe(AccountStatus.Pending);
    const users = await database
      .selectFrom('users')
      .selectAll()
      .where('account_id', '=', account.id)
      .execute();
    expect(users).toHaveLength(2);
    await database
      .updateTable('users')
      .set({ custom_name: 'Workspace alias' })
      .where('account_id', '=', account.id)
      .where('workspace_id', '=', second.id)
      .execute();
    subscribed = eventBus.subscribe((event) => {
      if (event.type === 'user.updated' && event.accountId === account.id)
        events.add(event.userId);
    });
    const before = await app.inject({ url: base, headers: operatorHeaders });
    expect(before.statusCode).toBe(200);
    expect(
      before.json().items.some((item: { id: string }) => item.id === account.id)
    ).toBe(false);
    const approvalPath = base + '/' + account.id + '/approve';
    expect(
      (
        await app.inject({
          method: 'POST',
          url: approvalPath,
          headers: operatorHeaders,
        })
      ).statusCode
    ).toBe(409);

    const registered = await register(
      email,
      'Chosen Registered Name',
      password
    );
    expect(registered.statusCode).toBe(400);
    expect(registered.json().code).toBe(
      ApiErrorCode.AccountPendingVerification
    );
    expect((await login(email, password)).json().code).toBe(
      ApiErrorCode.AccountPendingVerification
    );
    expect(
      (
        await database
          .selectFrom('accounts')
          .select('status')
          .where('id', '=', account.id)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe(AccountStatus.Unverified);
    expect(
      (await app.inject({ url: base, headers: ownerHeaders })).statusCode
    ).toBe(403);
    expect(
      (await app.inject({ url: base, headers: nonOperatorHeaders })).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: approvalPath,
          headers: ownerHeaders,
        })
      ).statusCode
    ).toBe(403);

    const delegated = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/agent-management-keys',
      headers: operatorHeaders,
      payload: {
        workspaceId: null,
        name: 'manager',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    expect(delegated.statusCode).toBe(201);
    const manager = buildAuthHeader(delegated.json().token);
    expect((await app.inject({ url: base, headers: manager })).statusCode).toBe(
      401
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: approvalPath,
          headers: manager,
        })
      ).statusCode
    ).toBe(401);

    const waiting = await app.inject({ url: base, headers: operatorHeaders });
    expect(waiting.json().count).toBeGreaterThan(0);
    expect(waiting.json().items).toContainEqual(
      expect.objectContaining({
        id: account.id,
        name: 'Chosen Registered Name',
        email,
      })
    );

    const approvals = await Promise.all([
      app.inject({
        method: 'POST',
        url: approvalPath,
        headers: operatorHeaders,
      }),
      app.inject({
        method: 'POST',
        url: approvalPath,
        headers: operatorHeaders,
      }),
    ]);
    expect(approvals.map((result) => result.statusCode)).toEqual([200, 200]);
    expect(
      approvals.map((result) => result.json().alreadyApproved).sort()
    ).toEqual([false, true]);
    expect(
      await database
        .selectFrom('account_approval_audit')
        .selectAll()
        .where('target_account_id', '=', account.id)
        .execute()
    ).toHaveLength(1);
    expect(events).toEqual(new Set(users.map((user) => user.id)));
    const names = await database
      .selectFrom('users')
      .selectAll()
      .where('account_id', '=', account.id)
      .execute();
    expect(names.find((user) => user.workspace_id === first.id)).toMatchObject({
      name: 'Chosen Registered Name',
      role: 'collaborator',
    });
    expect(names.find((user) => user.workspace_id === second.id)).toMatchObject(
      {
        name: 'Chosen Registered Name',
        role: 'guest',
        custom_name: 'Workspace alias',
      }
    );
    expect((await login(email, password)).statusCode).toBe(200);
    const history = await app.inject({
      url: base + '/history',
      headers: operatorHeaders,
    });
    expect(history.json().items).toContainEqual(
      expect.objectContaining({
        target_account_id: account.id,
        approved_by: operator.id,
      })
    );
    expect(
      (await app.inject({ url: base, headers: operatorHeaders }))
        .json()
        .items.some((item: { id: string }) => item.id === account.id)
    ).toBe(false);
  } finally {
    if (subscribed) eventBus.unsubscribe(subscribed);
    config.account.verificationType = oldVerification;
    config.administration.operatorAccountIds = oldOperators;
    invitationJobs.mockRestore();
  }
});

it('does not allow OTP verification, password reset or historical device tokens to bypass manual approval', async () => {
  const old = config.account.verificationType;
  config.account.verificationType = 'manual';
  try {
    const account = await createAccount({
      status: AccountStatus.Unverified,
      password: 'Original123!',
    });
    const headers = await auth(account.id);
    expect(
      (
        await app.inject({
          url: '/client/v1/accounts/creation-capabilities',
          headers,
        })
      ).statusCode
    ).toBe(401);
    const makeOtp = async () => {
      const id = generateId(IdType.OtpCode);
      await saveOtp(id, {
        id,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        otp: '123456',
        attributes: { accountId: account.id, attempts: 0 },
      });
      return id;
    };
    const otp = await makeOtp();
    const verify = await app.inject({
      method: 'POST',
      url: '/client/v1/auth/email/verify',
      payload: { id: otp, otp: '123456' },
    });
    expect(verify.statusCode).toBe(400);
    expect(verify.json().code).toBe(ApiErrorCode.AccountPendingVerification);
    const resetId = await makeOtp();
    const reset = await app.inject({
      method: 'POST',
      url: '/client/v1/auth/email/password-reset/complete',
      payload: { id: resetId, otp: '123456', password: 'NewPassword123!' },
    });
    expect(reset.statusCode).toBe(200);
    expect(
      (
        await database
          .selectFrom('accounts')
          .select('status')
          .where('id', '=', account.id)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe(AccountStatus.Unverified);
    expect((await login(account.email, 'NewPassword123!')).json().code).toBe(
      ApiErrorCode.AccountPendingVerification
    );
  } finally {
    config.account.verificationType = old;
  }
});

it('requires approval of new and invited Google accounts in manual mode, preserving automatic/email Google behavior', async () => {
  const invitationJobs = vi
    .spyOn(jobService, 'addJob')
    .mockResolvedValue(undefined);
  const oldVerification = config.account.verificationType;
  const oldGoogle = config.account.google;
  config.account.google = {
    enabled: true,
    clientId: 'dummy-client',
    clientSecret: 'dummy-secret',
  };
  let profile = {
    id: 'google-test-1',
    email: 'google-' + generateId(IdType.Account) + '@example.com',
    name: 'Google Name',
    verified_email: true,
  };
  const post = vi.spyOn(ky, 'post').mockReturnValue({
    json: async () => ({ access_token: 'synthetic-google-token' }),
  } as never);
  const get = vi
    .spyOn(ky, 'get')
    .mockImplementation(() => ({ json: async () => profile }) as never);
  const googleLogin = () =>
    app.inject({
      method: 'POST',
      url: '/client/v1/auth/google/login',
      payload: { code: 'test-code' },
    });
  try {
    config.account.verificationType = 'manual';
    const pending = await createAccount({
      email: profile.email,
      status: AccountStatus.Pending,
    });
    const invited = await googleLogin();
    expect(invited.statusCode).toBe(400);
    expect(invited.json().code).toBe(ApiErrorCode.AccountPendingVerification);
    expect(
      await database
        .selectFrom('accounts')
        .selectAll()
        .where('id', '=', pending.id)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ status: AccountStatus.Unverified, name: 'Google Name' });
    expect((await googleLogin()).statusCode).toBe(400);
    profile = {
      ...profile,
      id: 'google-test-2',
      email: 'google-new-' + generateId(IdType.Account) + '@example.com',
    };
    const newManual = await googleLogin();
    expect(newManual.statusCode).toBe(400);
    expect(
      (
        await database
          .selectFrom('accounts')
          .select('status')
          .where('email', '=', profile.email)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe(AccountStatus.Unverified);
    for (const mode of ['automatic', 'email'] as const) {
      config.account.verificationType = mode;
      profile = {
        ...profile,
        id: 'google-' + mode,
        email:
          'google-' + mode + '-' + generateId(IdType.Account) + '@example.com',
      };
      expect((await googleLogin()).statusCode).toBe(200);
    }
  } finally {
    invitationJobs.mockRestore();
    post.mockRestore();
    get.mockRestore();
    config.account.google = oldGoogle;
    config.account.verificationType = oldVerification;
  }
});
it('keeps email verification OTP activation in email mode', async () => {
  const old = config.account.verificationType;
  config.account.verificationType = 'email';
  try {
    const account = await createAccount({
      status: AccountStatus.Unverified,
      password: 'ValidPass123!',
    });
    const id = generateId(IdType.OtpCode);
    await saveOtp(id, {
      id,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      otp: '123456',
      attributes: { accountId: account.id, attempts: 0 },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/client/v1/auth/email/verify',
      payload: { id, otp: '123456' },
    });
    expect(response.statusCode).toBe(200);
    expect(
      (
        await database
          .selectFrom('accounts')
          .select('status')
          .where('id', '=', account.id)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe(AccountStatus.Active);
  } finally {
    config.account.verificationType = old;
  }
});
