import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  AccountStatus,
  type SignInProviderSettings,
  UserStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import type { SelectAccount } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { createOperatorLink } from '@colanode/server/lib/sign-in-provider/operator-link';
import {
  areKeysPaused,
  findEndedSessions,
} from '@colanode/server/lib/sign-in-provider/settings';

import { buildTestApp } from '../helpers/app';
import { type Person, startProvider } from '../helpers/provider';
import {
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const original = {
  web: config.web,
  operators: config.administration.operatorAccountIds,
  keyDirectory: config.account.signInProvider.keyDirectory,
};
const AUTH = '/client/v1/auth';
const OWN = '/client/v1/accounts/sign-in-provider';
const ADMIN = '/client/v1/accounts/server-administration/sign-in-provider';

let provider: Awaited<ReturnType<typeof startProvider>>;
let operator: SelectAccount;
let operatorToken: string;
let directory: string;
let ip = 0;

// Every sign-in comes from another address, so that the limits do not add up.
const nextIp = () => `198.51.${100 + ((ip >> 8) & 1)}.${++ip & 255}`;

const createPair = () => {
  const verifier = randomBytes(32).toString('base64url');
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
};

const person = (name: string, more: Partial<Person> = {}): Person => ({
  sub: `subject-${name}`,
  email: `${name}@corp.example`,
  email_verified: true,
  name,
  ...more,
});

const settings = (
  more: Partial<SignInProviderSettings> = {}
): SignInProviderSettings => ({
  name: 'Corp ID',
  issuer: provider.issuer,
  clientId: provider.clientId,
  emailDomains: ['corp.example'],
  emailTrust: 'verified-claim',
  confirmation: 'fresh-sign-in',
  twoStepMark: null,
  required: 'optional',
  signInAgainAfterDays: 7,
  ...more,
});

const start = async (input: {
  purpose?: string;
  challenge: string;
  port?: number;
  headers?: Record<string, string>;
}) => {
  const { headers, purpose = 'sign-in', ...rest } = input;
  const response = await app.inject({
    method: 'GET',
    url: `${AUTH}/provider/start`,
    query: {
      purpose,
      challenge: rest.challenge,
      ...(rest.port && { port: String(rest.port) }),
    },
    headers,
    remoteAddress: nextIp(),
  });
  return {
    response,
    location: response.headers.location as string,
    cookie: String(response.headers['set-cookie'] ?? '').split(';')[0]!,
  };
};

const comeBack = async (back: URL, cookie?: string) =>
  (
    await app.inject({
      method: 'GET',
      url: back.pathname + back.search,
      headers: cookie ? { cookie } : {},
      remoteAddress: nextIp(),
    })
  ).headers.location as string;

/** What the app reads from the address at the end. */
const readEnd = (location: string) => {
  const url = new URL(location);
  return new URLSearchParams(url.hash ? url.hash.slice(1) : url.search);
};

const goThrough = async (
  who: Person,
  input: { purpose?: string; challenge: string; port?: number }
) => {
  const { location, cookie } = await start(input);
  return readEnd(await comeBack(provider.signIn(location, who), cookie));
};

const post = (url: string, payload: object, token?: string) =>
  app.inject({
    method: 'POST',
    url,
    payload,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    remoteAddress: nextIp(),
  });

const signIn = async (who: Person) => {
  const { verifier, challenge } = createPair();
  const end = await goThrough(who, { challenge });
  const ticket = end.get('ticket');
  if (!ticket) return { problem: end.get('problem') };
  const response = await post(`${AUTH}/provider/complete`, {
    ticket,
    verifier,
  });
  return { status: response.statusCode, body: response.json() };
};

const read = (token: string, url = OWN) =>
  app.inject({
    method: 'GET',
    url,
    headers: { authorization: `Bearer ${token}` },
  });

const version = async () =>
  (
    await database
      .selectFrom('sign_in_provider')
      .select('version')
      .where('id', '=', 1)
      .executeTakeFirstOrThrow()
  ).version;

const activate = async (
  next: SignInProviderSettings,
  options: { token?: string; who?: Person; proof?: object } = {}
) => {
  const token = options.token ?? operatorToken;
  const { verifier, challenge } = createPair();
  const draft = await post(
    `${ADMIN}/draft`,
    {
      settings: next,
      clientSecret: provider.clientSecret,
      expectedVersion: await version(),
      challenge,
      ...(options.proof ?? { currentPassword: 'password123' }),
    },
    token
  );
  if (draft.statusCode !== 204) return draft;
  const end = await goThrough(options.who ?? person('operator'), {
    purpose: 'activate',
    challenge,
  });
  const ticket = end.get('ticket');
  if (!ticket) throw new Error(`No ticket: ${end.get('problem')}`);
  return post(`${ADMIN}/activate`, { ticket, verifier }, token);
};

/** Changes who has to use the provider without going through the screens. */
const require = async (required: SignInProviderSettings['required']) => {
  const row = await database
    .selectFrom('sign_in_provider')
    .select('active')
    .where('id', '=', 1)
    .executeTakeFirstOrThrow();
  await database
    .updateTable('sign_in_provider')
    .set({ active: JSON.stringify({ ...row.active, required }) })
    .where('id', '=', 1)
    .execute();
};

const reset = async () => {
  await database.deleteFrom('account_identities').execute();
  await database.deleteFrom('account_link_requests').execute();
  await database.deleteFrom('server_operators').execute();
  await database
    .updateTable('sign_in_provider')
    .set({
      active: null,
      connection_id: null,
      secret: null,
      draft: null,
      draft_secret: null,
    })
    .where('id', '=', 1)
    .execute();
};

/** An account that nobody has signed in to yet. */
const invite = async (email: string) => {
  const { id } = await createAccount({ email, status: AccountStatus.Pending });
  return database
    .updateTable('accounts')
    .set({ password: null })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
};

let count = 0;
const fresh = (name = 'person') => `${name}-${++count}`;

beforeAll(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sign-in-provider-'));
  config.web = { protocol: 'https', domain: 'app.example.test' };
  config.account.signInProvider.keyDirectory = directory;
  provider = await startProvider();
  await app.ready();
  operator = await createAccount({ email: 'operator@corp.example' });
  config.administration.operatorAccountIds = [operator.id];
});

afterAll(async () => {
  await reset();
  config.web = original.web;
  config.administration.operatorAccountIds = original.operators;
  config.account.signInProvider.keyDirectory = original.keyDirectory;
  await provider.stop();
  await app.close();
  await fs.rm(directory, { recursive: true, force: true });
});

beforeEach(async () => {
  provider.behavior = {};
  await reset();
  // Each test proves again who the operator is.
  await redis.del(`rt:pc:${operator.id}`);
  operatorToken = (await createDevice({ accountId: operator.id })).token;
});

describe('a server without a sign-in provider', () => {
  it('shows and changes nothing', async () => {
    const response = await app.inject({ method: 'GET', url: '/config' });
    expect(response.json().account).not.toHaveProperty('provider');
    const { challenge } = createPair();
    const { location } = await start({ challenge });
    expect(location).toBe(
      `https://app.example.test/auth/provider#problem=unavailable&for=${challenge}`
    );
    expect(await createOperatorLink(operator.email)).toBe('not-connected');
    const account = await createAccount();
    const login = await post(`${AUTH}/email/login`, {
      email: account.email,
      password: 'password123',
    });
    expect(login.json().type).toBe('success');
  });
});

describe('connecting', () => {
  it('becomes active only after the operator signed in with it', async () => {
    const { challenge } = createPair();
    const draft = await post(
      `${ADMIN}/draft`,
      {
        settings: settings(),
        clientSecret: provider.clientSecret,
        expectedVersion: await version(),
        challenge,
        currentPassword: 'password123',
      },
      operatorToken
    );
    expect(draft.statusCode).toBe(204);
    // Nobody else can sign in with it, or start with another secret.
    expect((await start({ challenge })).location).toContain('unavailable');
    expect(
      (await start({ purpose: 'activate', challenge: createPair().challenge }))
        .location
    ).toContain('unavailable');

    expect((await activate(settings())).statusCode).toBe(204);
    const overview = (await read(operatorToken, ADMIN)).json();
    expect(overview).toMatchObject({
      active: { name: 'Corp ID' },
      linkedPeople: 1,
      selfLinked: true,
      callbackUrl: 'https://app.example.test/client/v1/auth/provider/callback',
    });
    expect(JSON.stringify(overview)).not.toContain(provider.clientSecret);
    const response = await app.inject({ method: 'GET', url: '/config' });
    expect(response.json().account.provider).toEqual({
      name: 'Corp ID',
      startUrl: 'https://app.example.test/client/v1/auth/provider/start',
      webOrigin: 'https://app.example.test',
      otherWays: true,
    });
  });

  it('stores the client secret encrypted, for its provider only', async () => {
    await activate(settings());
    const row = await database
      .selectFrom('sign_in_provider')
      .selectAll()
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain(provider.clientSecret);
    await database
      .updateTable('sign_in_provider')
      .set({
        active: JSON.stringify({ ...row.active, clientId: 'another-client' }),
      })
      .where('id', '=', 1)
      .execute();
    expect(
      (await start({ challenge: createPair().challenge })).location
    ).toContain('unavailable');
  });

  it('is refused when other settings were entered meanwhile', async () => {
    const enter = async (clientId: string, challenge: string) =>
      post(
        `${ADMIN}/draft`,
        {
          settings: settings({ clientId }),
          clientSecret: provider.clientSecret,
          expectedVersion: await version(),
          challenge,
          currentPassword: 'password123',
        },
        operatorToken
      );
    const { verifier, challenge } = createPair();
    expect((await enter(provider.clientId, challenge)).statusCode).toBe(204);
    const end = await goThrough(person('operator'), {
      purpose: 'activate',
      challenge,
    });
    const other = await enter('another-client', createPair().challenge);
    expect(other.statusCode).toBe(204);
    const response = await post(
      `${ADMIN}/activate`,
      { ticket: end.get('ticket'), verifier },
      operatorToken
    );
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect((await read(operatorToken, ADMIN)).json().active).toBeNull();
  });

  it('sends the client secret in the way the provider accepts', async () => {
    provider.behavior = { secretInBody: true };
    expect((await activate(settings())).statusCode).toBe(204);
  });

  it('is refused without a proof, to others, and with old settings', async () => {
    expect((await activate(settings(), { proof: {} })).statusCode).toBe(400);
    const other = await createDevice({ accountId: (await createAccount()).id });
    expect(
      (await activate(settings(), { token: other.token })).statusCode
    ).toBe(403);
    const response = await post(
      `${ADMIN}/draft`,
      {
        settings: settings(),
        clientSecret: provider.clientSecret,
        expectedVersion: (await version()) + 1,
        challenge: createPair().challenge,
        currentPassword: 'password123',
      },
      operatorToken
    );
    expect(response.statusCode).toBe(409);
  });

  it.each([
    'http://id.example.test',
    'https://login.microsoftonline.com/common/v2.0',
    'https://user:word@id.example.test',
  ])('refuses the issuer %s', async (issuer) => {
    expect((await activate(settings({ issuer }))).statusCode).toBe(400);
  });
});

describe('signing in', () => {
  beforeEach(async () => {
    expect((await activate(settings())).statusCode).toBe(204);
  });

  it('creates an account and signs in to the same one again', async () => {
    const who = person(fresh());
    const first = await signIn(who);
    expect(first.body).toMatchObject({
      type: 'success',
      account: { email: who.email },
    });
    // The address at the provider may change. The person stays the same.
    const again = await signIn({ ...who, email: `${fresh()}@corp.example` });
    expect(again.body.account.id).toBe(first.body.account.id);
  });

  it('hands the ticket to the desktop app on this computer only', async () => {
    const { verifier, challenge } = createPair();
    const { location, cookie } = await start({ challenge, port: 45123 });
    const end = await comeBack(
      provider.signIn(location, person(fresh())),
      cookie
    );
    expect(end).toMatch(/^http:\/\/127\.0\.0\.1:45123\/\?ticket=/);
    const response = await post(`${AUTH}/provider/complete`, {
      ticket: readEnd(end).get('ticket'),
      verifier,
    });
    expect(response.json().type).toBe('success');
  });

  it('takes no address from the request', async () => {
    const { challenge } = createPair();
    const { location, response } = await start({
      challenge,
      headers: {
        host: 'elsewhere.example',
        origin: 'https://elsewhere.example',
      },
    });
    expect(new URL(location).searchParams.get('redirect_uri')).toBe(
      'https://app.example.test/client/v1/auth/provider/callback'
    );
    expect(response.headers['set-cookie']).toMatch(
      /^__Host-.*HttpOnly; SameSite=Lax; Secure$/
    );
    const extra = await app.inject({
      method: 'GET',
      url: `${AUTH}/provider/start?purpose=sign-in&challenge=${challenge}&redirect=https://elsewhere.example`,
      remoteAddress: nextIp(),
    });
    expect(extra.statusCode).toBe(400);
  });

  it('needs the browser that started it', async () => {
    const { location } = await start({ challenge: createPair().challenge });
    const exchanges = provider.exchanges;
    const end = await comeBack(provider.signIn(location, person(fresh())));
    expect(readEnd(end).get('problem')).toBe('expired');
    expect(provider.exchanges).toBe(exchanges);
  });

  it('accepts each answer and each ticket once', async () => {
    const { verifier, challenge } = createPair();
    const { location, cookie } = await start({ challenge });
    const back = provider.signIn(location, person(fresh()));
    const ticket = readEnd(await comeBack(back, cookie)).get('ticket');
    expect(ticket).toBeTruthy();
    expect(readEnd(await comeBack(back, cookie)).get('problem')).toBe(
      'expired'
    );
    const complete = () =>
      post(`${AUTH}/provider/complete`, { ticket, verifier });
    expect((await complete()).statusCode).toBe(200);
    expect((await complete()).statusCode).toBe(400);
  });

  it('gives a ticket only to the app that started it', async () => {
    const { verifier, challenge } = createPair();
    const ticket = (await goThrough(person(fresh()), { challenge })).get(
      'ticket'
    );
    expect(
      (
        await post(`${AUTH}/provider/complete`, {
          ticket,
          verifier: createPair().verifier,
        })
      ).statusCode
    ).toBe(400);
    // It is gone, also for the right one.
    expect(
      (await post(`${AUTH}/provider/complete`, { ticket, verifier })).statusCode
    ).toBe(400);
  });

  it.each([
    ['another issuer', { iss: 'https://elsewhere.example' }],
    ['another audience', { aud: 'another-client' }],
    ['another nonce', { nonce: 'another' }],
    ['no nonce', { nonce: undefined }],
    ['a past lifetime', { exp: 1_000_000_000 }],
    ['no subject', { sub: undefined }],
  ])('refuses an ID token with %s', async (_, changed) => {
    provider.behavior = { claims: (claims) => ({ ...claims, ...changed }) };
    expect(await signIn(person(fresh()))).toEqual({ problem: 'failed' });
  });

  it.each(['other-key', 'none'] as const)(
    'refuses an ID token signed with: %s',
    async (signature) => {
      provider.behavior = { signature };
      expect(await signIn(person(fresh()))).toEqual({ problem: 'failed' });
    }
  );

  it('refuses an answer without an ID token', async () => {
    provider.behavior = { withoutIdToken: true };
    expect(await signIn(person(fresh()))).toEqual({ problem: 'failed' });
  });

  it('reads the ID token and the userinfo endpoint every time', async () => {
    const who = person(fresh());
    provider.behavior.details = { sub: 'somebody-else' };
    expect(await signIn(who)).toEqual({ problem: 'failed' });
    provider.behavior.details = { email: 'other@corp.example' };
    expect(await signIn(who)).toEqual({ problem: 'failed' });
    // Not every provider tells the address there.
    provider.behavior.details = {
      email: undefined,
      email_verified: undefined,
    };
    expect((await signIn(who)).body.type).toBe('success');
  });

  it('accepts an address that is only at the userinfo endpoint', async () => {
    // Okta can leave the address and the name out of the ID token when the
    // client also receives an access token.
    provider.behavior = {
      onlyWhenAsked: ['email', 'email_verified', 'name'],
    };
    const who = person(fresh(), { sub: `00u${fresh()}`, ver: 1, idp: '00o1' });
    expect((await signIn(who)).body).toMatchObject({
      type: 'success',
      account: { email: who.email, name: who.name },
    });
    provider.behavior.details = { sub: 'somebody-else' };
    expect(await signIn(person(fresh()))).toEqual({ problem: 'failed' });
  });

  it.each([false, 'true', undefined])(
    'does not create an account when the address is checked: %s',
    async (email_verified) => {
      const who = person(fresh(), { email_verified });
      expect((await signIn(who)).status).toBe(400);
      expect(
        await database
          .selectFrom('accounts')
          .select('id')
          .where('email', '=', who.email!)
          .executeTakeFirst()
      ).toBeUndefined();
    }
  );
});

describe('an account that was there before', () => {
  beforeEach(async () => {
    await activate(settings());
  });

  it('is opened only after its owner confirmed once', async () => {
    const name = fresh();
    const account = await createAccount({ email: `${name}@corp.example` });
    const who = person(name, { email: `${name.toUpperCase()}@Corp.Example` });
    const { body } = await signIn(who);
    expect(body).toMatchObject({ type: 'link', email: account.email });
    expect(body).not.toHaveProperty('token');

    const link = (currentPassword: string) =>
      post(`${AUTH}/provider/link`, { link: body.link, currentPassword });
    expect((await link('wrong-password')).statusCode).toBe(400);
    const linked = await link('password123');
    expect(linked.json().account.id).toBe(account.id);
    expect((await link('password123')).statusCode).toBe(400);
    expect((await signIn(who)).body.type).toBe('success');
  });

  it('is not opened to a second person with the same address', async () => {
    const name = fresh();
    await signIn(person(name));
    const second = await signIn(person(name, { sub: 'another-subject' }));
    expect(second.status).toBe(400);
  });

  it('is handed over when it was only invited', async () => {
    const name = fresh();
    const invited = await invite(`${name}@corp.example`);
    // The provider does not vouch for the address.
    expect((await signIn(person(name, { email_verified: false }))).status).toBe(
      400
    );
    const { body } = await signIn(person(name));
    expect(body.account.id).toBe(invited.id);
  });

  it('stays closed to addresses outside the organization', async () => {
    const name = fresh();
    await invite(`${name}@outside.example`);
    expect(
      (await signIn(person(name, { email: `${name}@outside.example` }))).status
    ).toBe(400);
  });

  it('is not opened while it is suspended', async () => {
    const who = person(fresh());
    const { body } = await signIn(who);
    await database
      .updateTable('accounts')
      .set({ status: AccountStatus.Suspended })
      .where('id', '=', body.account.id)
      .execute();
    expect((await signIn(who)).body.code).toBe('account_suspended');
  });
});

describe('an account that only an operator can match', () => {
  beforeEach(async () => {
    expect((await activate(settings())).statusCode).toBe(204);
  });

  const waiting = async () =>
    (await read(operatorToken, ADMIN)).json().requests as {
      id: string;
      email: string;
      isTrusted: boolean;
      accounts: { id: string; isConfirmed: boolean; isLinked: boolean }[];
    }[];
  const approve = (payload: object, token = operatorToken) =>
    post(`${ADMIN}/requests/approve`, payload, token);
  const proof = { currentPassword: 'password123' };
  const attributes = JSON.stringify({ emailVerified: true });

  it('stays closed until an operator connects it', async () => {
    const name = fresh();
    const account = await createAccount({ email: `${name}@corp.example` });
    await database
      .updateTable('accounts')
      .set({ attributes })
      .where('id', '=', account.id)
      .execute();
    const { token } = await createDevice({ accountId: account.id });
    const who = person(name);
    const { body } = await signIn(who);
    expect(await waiting()).toEqual([]);
    const ask = () => post(`${AUTH}/provider/link/ask`, { link: body.link });
    expect((await ask()).statusCode).toBe(204);
    expect((await ask()).statusCode).toBe(400);

    const [request] = await waiting();
    expect(request).toMatchObject({
      email: account.email,
      isTrusted: true,
      accounts: [{ id: account.id, isConfirmed: true, isLinked: false }],
    });
    const input = { id: request!.id, accountId: account.id, replace: false };
    expect((await approve(input)).statusCode).toBe(400);
    expect((await approve({ ...input, ...proof }, token)).statusCode).toBe(403);
    expect((await signIn(who)).body.type).toBe('link');
    expect((await approve({ ...input, ...proof })).statusCode).toBe(204);
    expect((await approve({ ...input, ...proof })).statusCode).toBe(409);
    expect((await signIn(who)).body.account.id).toBe(account.id);
    // It was the owner's before, so nothing they had is taken away.
    expect((await read(token)).statusCode).toBe(200);
    expect(await waiting()).toEqual([]);
  });

  it('keeps no password that nobody confirmed', async () => {
    const name = fresh();
    const account = await createAccount({
      email: `${name}@corp.example`,
      status: AccountStatus.Unverified,
    });
    const { token } = await createDevice({ accountId: account.id });
    const who = person(name);
    expect((await signIn(who)).status).toBe(400);
    const [request] = await waiting();
    expect(request!.accounts[0]!.isConfirmed).toBe(false);
    const { statusCode } = await approve({
      id: request!.id,
      accountId: account.id,
      replace: false,
      ...proof,
    });
    expect(statusCode).toBe(204);
    expect((await read(token)).statusCode).toBe(401);
    expect(
      (
        await post(`${AUTH}/email/login`, {
          email: account.email,
          password: 'password123',
        })
      ).statusCode
    ).toBe(400);
    expect((await signIn(who)).body.account.id).toBe(account.id);
  });

  it('moves from an earlier sign-in only when that was meant', async () => {
    const name = fresh();
    const before = (await signIn(person(name))).body;
    const who = person(name, { sub: `${name}-new` });
    await signIn(who);
    const [request] = await waiting();
    const input = {
      id: request!.id,
      accountId: before.account.id,
      ...proof,
    };
    expect(request!.accounts[0]!.isLinked).toBe(true);
    expect((await approve({ ...input, replace: false })).statusCode).toBe(409);
    // The person can still be connected: a refusal does not use it up.
    expect(await waiting()).toHaveLength(1);
    expect((await approve({ ...input, replace: true })).statusCode).toBe(204);
    expect((await read(before.token)).statusCode).toBe(401);
    expect((await signIn(who)).body.account.id).toBe(before.account.id);
    expect((await signIn(person(name))).status).toBe(400);
  });

  it('is never the account of another operator', async () => {
    const name = fresh();
    const account = await createAccount({ email: `${name}@corp.example` });
    await database
      .insertInto('server_operators')
      .values({ account_id: account.id })
      .execute();
    const { body } = await signIn(person(name));
    await post(`${AUTH}/provider/link/ask`, { link: body.link });
    const [request] = await waiting();
    expect(request!.accounts[0]).toMatchObject({ isOperator: true });
    const input = { id: request!.id, accountId: account.id, replace: false };
    expect((await approve({ ...input, ...proof })).statusCode).toBe(409);
    expect((await signIn(person(name))).body.type).toBe('link');
  });

  it('is an invitation whose address the provider did not check', async () => {
    const unchecked = { emailTrust: 'administrator-managed' } as const;
    expect((await activate(settings(unchecked))).statusCode).toBe(204);
    const name = fresh();
    const invited = await invite(`${name}@corp.example`);
    const who = person(name, { email_verified: undefined });
    expect((await signIn(who)).status).toBe(400);
    const [request] = await waiting();
    const input = { id: request!.id, accountId: invited.id, replace: false };
    expect((await approve({ ...input, ...proof })).statusCode).toBe(204);
    expect((await signIn(who)).body.account.id).toBe(invited.id);

    // New people still get in, without a mark that the address was checked.
    const other = person(fresh(), { email_verified: undefined });
    const { body } = await signIn(other);
    const { attributes: stored } = await database
      .selectFrom('accounts')
      .select('attributes')
      .where('id', '=', body.account.id)
      .executeTakeFirstOrThrow();
    expect(stored?.emailVerified).toBeUndefined();
  });

  it('takes no account with another address, and can be dismissed', async () => {
    const name = fresh();
    await invite(`${name}@corp.example`);
    const other = await createAccount({ email: `${fresh()}@corp.example` });
    await signIn(person(name, { email_verified: false }));
    const [request] = await waiting();
    expect(request!.isTrusted).toBe(false);
    const { statusCode } = await approve({
      id: request!.id,
      accountId: other.id,
      replace: false,
      ...proof,
    });
    expect(statusCode).toBe(409);
    await post(`${ADMIN}/requests/decline`, { id: request!.id }, operatorToken);
    expect(await waiting()).toEqual([]);
  });
});

describe('people who have to use the provider', () => {
  beforeEach(async () => {
    await activate(settings());
  });

  it('cannot come in or stay in another way', async () => {
    const email = `${fresh()}@corp.example`;
    const account = await createAccount({ email });
    const outsider = await createAccount();
    const before = await createDevice({ accountId: account.id });
    const outside = await createDevice({ accountId: outsider.id });
    expect((await read(before.token)).statusCode).toBe(200);
    await require('organization');

    expect((await read(before.token)).statusCode).toBe(401);
    expect((await read(outside.token)).statusCode).toBe(200);
    expect(
      await findEndedSessions([before.device.id, outside.device.id])
    ).toEqual(new Set([before.device.id]));
    for (const [url, payload] of [
      ['email/login', { email, password: 'password123' }],
      ['email/register', { email, password: 'password123', name: 'x' }],
      ['email/password-reset/init', { email }],
    ] as const)
      expect((await post(`${AUTH}/${url}`, payload)).json().code).toBe(
        'provider_required'
      );
    // The answer is the same for an address nobody has.
    expect(
      (
        await post(`${AUTH}/email/login`, {
          email: `${fresh()}@corp.example`,
          password: 'password123',
        })
      ).json().code
    ).toBe('provider_required');

    // Nothing was deleted, so lifting the rule brings the session back.
    await require('optional');
    expect((await read(before.token)).statusCode).toBe(200);
  });

  it('are server operators first', async () => {
    const old = await createDevice({ accountId: operator.id });
    const account = await createAccount();
    const { token } = await createDevice({ accountId: account.id });
    await require('operators');
    expect((await read(old.token)).statusCode).toBe(401);
    expect((await read(token)).statusCode).toBe(200);
    // The device that connected the provider was let in by it.
    expect((await read(operatorToken)).statusCode).toBe(200);
  });

  it('sign in again after the chosen number of days', async () => {
    await require('everyone');
    const { body } = await signIn(person(fresh()));
    expect((await read(body.token)).statusCode).toBe(200);
    const at = (days: number) =>
      database
        .updateTable('devices')
        .set({
          provider_confirmed_at: new Date(Date.now() - days * 86_400_000),
        })
        .where('id', '=', body.deviceId)
        .execute();
    await at(6.9);
    expect((await read(body.token)).statusCode).toBe(200);
    await at(7.1);
    expect((await read(body.token)).statusCode).toBe(401);
  });

  it('have keys that rest until they sign in', async () => {
    const who = person(fresh());
    const { body } = await signIn(who);
    const paused = () =>
      database
        .transaction()
        .execute((tx) => areKeysPaused(tx, body.account.id));
    await require('organization');
    expect(await paused()).toBe(false);
    await database
      .updateTable('account_identities')
      .set({ last_sign_in_at: new Date(Date.now() - 8 * 86_400_000) })
      .where('account_id', '=', body.account.id)
      .execute();
    expect(await paused()).toBe(true);
    await signIn(who);
    expect(await paused()).toBe(false);
  });

  it('keep their workspaces', async () => {
    const name = fresh();
    const account = await createAccount({ email: `${name}@corp.example` });
    const workspace = await createWorkspace({ createdBy: account.id });
    await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
      status: UserStatus.Active,
    });
    await require('everyone');
    const { body } = await signIn(person(name));
    const linked = await post(`${AUTH}/provider/link`, {
      link: body.link,
      currentPassword: 'password123',
    });
    expect(linked.json().workspaces).toEqual([
      expect.objectContaining({ id: workspace.id }),
    ]);
  });
});

describe('two steps at the provider', () => {
  const twoStepMark = {
    request: 'two-step',
    claim: 'amr',
    values: ['mfa'],
  } as const;

  it('has to be in the answer', async () => {
    const next = settings({ twoStepMark: { ...twoStepMark, values: ['mfa'] } });
    const operatorPerson = person('operator', { amr: ['pwd', 'mfa'] });
    expect((await activate(next, { who: operatorPerson })).statusCode).toBe(
      204
    );
    const who = person(fresh());
    expect(await signIn({ ...who, amr: ['pwd'] })).toEqual({
      problem: 'two-step',
    });
    expect(await signIn(who)).toEqual({ problem: 'two-step' });
    expect((await signIn({ ...who, amr: ['pwd', 'mfa'] })).body.type).toBe(
      'success'
    );
  });

  it('ends earlier sign-ins when it is added', async () => {
    await activate(settings());
    const { body } = await signIn(person(fresh()));
    await activate(
      settings({ twoStepMark: { ...twoStepMark, values: ['mfa'] } }),
      { who: person('operator', { amr: ['mfa'] }) }
    );
    await require('everyone');
    expect((await read(body.token)).statusCode).toBe(401);
  });
});

describe('an important change', () => {
  const disconnect = async (proof: object, token = operatorToken) =>
    post(
      `${ADMIN}/disconnect`,
      { expectedVersion: await version(), ...proof },
      token
    );
  const confirm = async (action: string, who = person('operator')) => {
    const { verifier, challenge } = createPair();
    const end = await goThrough(who, { purpose: 'confirm', challenge });
    return end.get('ticket')
      ? post(
          `${OWN}/confirm`,
          { ticket: end.get('ticket'), verifier, action },
          operatorToken
        )
      : null;
  };

  beforeEach(async () => {
    await activate(settings());
    await require('operators');
  });

  it('is confirmed with the provider, once, for that change', async () => {
    expect(
      (await disconnect({ currentPassword: 'password123' })).json().code
    ).toBe('provider_required');
    const other = (await confirm('ip-restriction'))!.json();
    expect((await disconnect(other)).statusCode).toBe(400);
    const proof = (await confirm('sign-in-provider'))!.json();
    const second = await createDevice({ accountId: operator.id });
    await database
      .updateTable('devices')
      .set({ provider_confirmed_at: new Date() })
      .where('id', '=', second.device.id)
      .execute();
    expect((await disconnect(proof)).statusCode).toBe(204);
    expect((await disconnect(proof)).statusCode).not.toBe(204);
  });

  it('needs the same person', async () => {
    expect(
      (await confirm('sign-in-provider', person(fresh())))!.statusCode
    ).toBe(400);
  });

  it('needs a sign-in from just now', async () => {
    provider.behavior = { withoutAuthTime: true };
    expect(await confirm('sign-in-provider')).toBeNull();
    provider.behavior = {
      claims: (claims) => ({
        ...claims,
        auth_time: Math.floor(Date.now() / 1000) - 600,
      }),
    };
    expect(await confirm('sign-in-provider')).toBeNull();
  });
});

describe('the way in when the provider cannot be used', () => {
  const use = (token: string) => post(`${AUTH}/operator-link`, { token });

  beforeEach(async () => {
    await activate(settings());
    await require('everyone');
  });

  it('is for server operators, once', async () => {
    const other = await createAccount();
    expect(await createOperatorLink(other.email)).toBe('not-operator');
    const replaced = await createOperatorLink(operator.email);
    const link = await createOperatorLink(operator.email);
    if (typeof link === 'string' || typeof replaced === 'string')
      throw new Error('No link');
    expect((await use(replaced.token)).statusCode).toBe(400);
    const { token, deviceId } = (await use(link.token)).json();
    expect((await use(link.token)).statusCode).toBe(400);
    expect((await read(token)).statusCode).toBe(200);

    // It is enough to change the settings and get everybody back in.
    const off = await post(
      `${ADMIN}/disconnect`,
      { expectedVersion: await version() },
      token
    );
    expect(off.statusCode).toBe(204);
    const { expires_at } = await database
      .selectFrom('devices')
      .select('expires_at')
      .where('id', '=', deviceId)
      .executeTakeFirstOrThrow();
    expect(expires_at!.getTime() - Date.now()).toBeLessThanOrEqual(3_600_000);
  });

  it('ends with the operator', async () => {
    const link = await createOperatorLink(operator.email);
    if (typeof link === 'string') throw new Error('No link');
    config.administration.operatorAccountIds = [];
    try {
      expect((await use(link.token)).statusCode).toBe(400);
    } finally {
      config.administration.operatorAccountIds = [operator.id];
    }
  });
});
