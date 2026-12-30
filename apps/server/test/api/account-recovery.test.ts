import { EventEmitter } from 'node:events';

import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import {
  AccountStatus,
  ApiErrorCode,
  SESSION_EXPIRED_SOCKET_CODE,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import { buildLoginVerifyOutput } from '@colanode/server/lib/accounts';
import { config } from '@colanode/server/lib/config';
import { fetchOtp } from '@colanode/server/lib/otps';
import { jobService } from '@colanode/server/services/job-service';
import { socketService } from '@colanode/server/services/socket-service';

import { buildTestApp } from '../helpers/app';
import { createAccount, createDevice } from '../helpers/seed';

const app = buildTestApp();
const originalEmail = config.email;
const jobs = vi.spyOn(jobService, 'addJob');

const enableEmail = () => {
  config.email = {
    enabled: true,
    from: { email: 'no-reply@example.com', name: 'Test' },
    provider: {
      type: 'smtp',
      host: 'localhost',
      port: 587,
      secure: false,
      auth: { user: 'test', password: 'test' },
    },
  };
};

beforeEach(() => {
  jobs.mockReset().mockResolvedValue(undefined);
  enableEmail();
});
afterEach(() => {
  config.email = originalEmail;
});
afterAll(async () => {
  jobs.mockRestore();
  await app.close();
});

const post = (url: string, payload: object, remoteAddress = '192.0.2.1') =>
  app.inject({
    method: 'POST',
    url: '/client/v1/auth/' + url,
    payload,
    remoteAddress,
  });
const startReset = async (email: string) => {
  const response = await post('email/password-reset/init', { email });
  expect(response.statusCode).toBe(200);
  return response.json() as { id: string; expiresAt: string };
};
const completeReset = (id: string, otp: string, password = 'NewPass123!') =>
  post('email/password-reset/complete', { id, otp, password });
const login = (email: string, password: string, address?: string) =>
  post('email/login', { email, password }, address);
const readCode = async (id: string) => (await fetchOtp(id))!.otp;
const wrongCode = (code: string) =>
  (code[0] === '1' ? '2' : '1') + code.slice(1);

it('resets a password with the emailed code, once', async () => {
  const account = await createAccount({ password: 'OldPass123!' });
  const { id } = await startReset(account.email);
  expect(jobs).toHaveBeenCalledWith({
    type: 'email.password.reset.send',
    otpId: id,
  });
  const code = await readCode(id);
  expect((await completeReset(id, wrongCode(code))).statusCode).toBe(400);

  const results = await Promise.all([
    completeReset(id, code),
    completeReset(id, code),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  expect((await login(account.email, 'OldPass123!')).statusCode).toBe(400);
  expect((await login(account.email, 'NewPass123!')).statusCode).toBe(200);
});

it('closes the open connections of every device it signs out', async () => {
  const account = await createAccount({ password: 'OldPass123!' });
  const other = await createAccount();
  const connect = async (accountId: string) => {
    const { device } = await createDevice({ accountId });
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      pause: vi.fn(),
      resume: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
    });
    const ticket = await socketService.initSocket(
      { id: accountId, deviceId: device.id },
      { ip: '192.0.2.1', platform: 'test', version: 'test', type: 'web' }
    );
    expect(
      await socketService.addConnection(ticket, socket as unknown as WebSocket)
    ).toBe(true);
    return socket;
  };
  const sockets = [await connect(account.id), await connect(account.id)];
  const unrelated = await connect(other.id);
  try {
    const { id } = await startReset(account.email);
    const code = await readCode(id);
    expect((await completeReset(id, wrongCode(code))).statusCode).toBe(400);
    for (const socket of sockets) expect(socket.close).not.toHaveBeenCalled();

    expect((await completeReset(id, code)).statusCode).toBe(200);
    for (const socket of sockets)
      expect(socket.close).toHaveBeenCalledExactlyOnceWith(
        SESSION_EXPIRED_SOCKET_CODE
      );
    expect(unrelated.close).not.toHaveBeenCalled();
  } finally {
    for (const socket of [...sockets, unrelated]) socket.emit('close');
  }
});

it('creates no code when email is disabled and answers the same for any address', async () => {
  config.email = { enabled: false };
  const account = await createAccount();
  const known = await startReset(account.email);
  const unknown = await startReset('unknown-' + account.email);
  expect(Object.keys(known).sort()).toEqual(Object.keys(unknown).sort());
  expect(await fetchOtp(known.id)).toBeNull();
  const verify = await buildLoginVerifyOutput(account);
  expect(await fetchOtp(verify.id)).toBeNull();
  expect(jobs).not.toHaveBeenCalled();
  const refused = await Promise.all([
    completeReset(known.id, '12345678'),
    completeReset(unknown.id, '12345678'),
  ]);
  expect(refused[0]!.json()).toEqual(refused[1]!.json());
});

it.each(['reset', 'verify'] as const)(
  'counts every simultaneous attempt against one %s code',
  async (kind) => {
    const account = await createAccount({ status: AccountStatus.Unverified });
    const { id } =
      kind === 'reset'
        ? await startReset(account.email)
        : await buildLoginVerifyOutput(account);
    const code = await readCode(id);
    const attempt = (otp: string) =>
      kind === 'reset'
        ? completeReset(id, otp)
        : post('email/verify', { id, otp });
    const wrong = await Promise.all(
      Array.from({ length: 12 }, () => attempt(wrongCode(code)))
    );
    expect(wrong.every((r) => r.statusCode === 400)).toBe(true);
    const correct = await attempt(code);
    expect(correct.statusCode).toBe(400);
    expect(correct.json().code).toBe(ApiErrorCode.AccountOtpInvalid);
  }
);

it('limits attempts per account across codes, and login still works', async () => {
  const account = await createAccount({ password: 'OldPass123!' });
  const limit = config.rateLimits.authCode.limit;
  const outputs = await Promise.all(
    Array.from({ length: Math.ceil(limit / 4) }, () =>
      buildLoginVerifyOutput(account)
    )
  );
  await Promise.all(
    outputs.flatMap(({ id }) =>
      Array.from({ length: 4 }, async () =>
        completeReset(id, wrongCode(await readCode(id)))
      )
    )
  );
  const { id } = await startReset(account.email);
  expect((await completeReset(id, await readCode(id))).statusCode).toBe(400);
  expect((await login(account.email, 'OldPass123!')).statusCode).toBe(200);
  expect(await redis.ttl(`rt:oa:${account.id}`)).toBeGreaterThan(0);
});

it('keeps sign-in available after the reset and registration limits are used up', async () => {
  const account = await createAccount({ password: 'OldPass123!' });
  const limit = config.rateLimits.authEmail.limit;
  for (const [url, payload] of [
    ['email/password-reset/init', { email: account.email }],
    [
      'email/register',
      { email: account.email, name: 'Other', password: 'Other123!' },
    ],
  ] as const) {
    const responses = await Promise.all(
      Array.from({ length: limit + 1 }, () => post(url, payload))
    );
    expect(responses.filter((r) => r.statusCode === 429)).toHaveLength(1);
  }
  expect((await login(account.email, 'OldPass123!')).statusCode).toBe(200);
});

it('keeps sign-in available from a familiar address when other addresses use up the limit', async () => {
  const account = await createAccount({ password: 'OldPass123!' });
  const limit = config.rateLimits.authEmail.limit;
  const signIn = (address: string, password = 'OldPass123!') =>
    login(account.email, password, address);
  expect((await signIn('192.0.2.10')).statusCode).toBe(200);
  await Promise.all(
    Array.from({ length: limit + 5 }, (_, index) =>
      signIn(`198.51.100.${index + 1}`, 'WrongPass1!')
    )
  );
  expect((await signIn('198.51.100.200')).statusCode).toBe(429);
  expect((await signIn('192.0.2.10')).statusCode).toBe(200);

  await Promise.all(
    Array.from({ length: limit }, () => signIn('192.0.2.10', 'WrongPass1!'))
  );
  expect((await signIn('192.0.2.10')).statusCode).toBe(429);
  expect(
    await database
      .selectFrom('devices')
      .select('id')
      .where('account_id', '=', account.id)
      .execute()
  ).toHaveLength(2);
});
