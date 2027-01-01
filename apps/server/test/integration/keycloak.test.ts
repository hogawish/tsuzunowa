// Signs in through a real Keycloak. It runs only when one is named:
//
//   docker run --rm -p 127.0.0.1:8080:8080 \
//     -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=... \
//     quay.io/keycloak/keycloak:26.8.4 start-dev
//   TEST_KEYCLOAK_URL=http://127.0.0.1:8080 TEST_KEYCLOAK_PASSWORD=... \
//     npx vitest run test/integration/keycloak.test.ts
//
// It makes a realm of its own with made-up people, and removes it at the end.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { SignInProviderSettings } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';

import { buildTestApp } from '../helpers/app';
import { createAccount, createDevice } from '../helpers/seed';

const base = process.env.TEST_KEYCLOAK_URL;
const adminPassword = process.env.TEST_KEYCLOAK_PASSWORD ?? '';
const realm = `test-${randomUUID()}`;
const clientSecret = randomBytes(24).toString('hex');
const password = randomBytes(12).toString('hex');
const AUTH = '/client/v1/auth';
const OWN = '/client/v1/accounts/sign-in-provider';
const ADMIN = '/client/v1/accounts/server-administration/sign-in-provider';
const CALLBACK = `https://app.example.test${AUTH}/provider/callback`;

/** Follows redirects and keeps cookies, as far as Keycloak needs it. */
class Browser {
  private readonly cookies = new Map<string, string>();
  public forms = 0;

  private async request(url: string, init: RequestInit = {}) {
    const response = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: {
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';')[0]!;
      const at = pair.indexOf('=');
      const value = pair.slice(at + 1);
      if (value && !/max-age=0/i.test(line))
        this.cookies.set(pair.slice(0, at), value);
      else this.cookies.delete(pair.slice(0, at));
    }
    return response;
  }

  /** Ends at the address that Keycloak sends the browser back to. */
  public async signIn(address: string, username: string): Promise<URL> {
    let response = await this.request(address);
    for (let step = 0; step < 10; step++) {
      const location = response.headers.get('location');
      if (location?.startsWith(CALLBACK)) return new URL(location);
      if (location) {
        response = await this.request(new URL(location, base).toString());
        continue;
      }
      const page = await response.text();
      const action = /<form[^>]*action="([^"]+)"/.exec(page)?.[1];
      if (!action) throw new Error(`No form: ${response.status}`);
      this.forms += 1;
      response = await this.request(action.replaceAll('&amp;', '&'), {
        method: 'POST',
        body: new URLSearchParams({ username, password, credentialId: '' }),
      });
    }
    throw new Error('Keycloak did not come back.');
  }
}

describe.skipIf(!base)('signing in through Keycloak', () => {
  const app = buildTestApp();
  const original = {
    web: config.web,
    operators: config.administration.operatorAccountIds,
    keyDirectory: config.account.signInProvider.keyDirectory,
  };
  let directory: string;
  let token: string;
  let ip = 0;

  const admin = async (method: string, url: string, body?: object) => {
    const login = await fetch(
      `${base}/realms/master/protocol/openid-connect/token`,
      {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'password',
          client_id: 'admin-cli',
          username: 'admin',
          password: adminPassword,
        }),
      }
    );
    const { access_token } = (await login.json()) as { access_token: string };
    const response = await fetch(`${base}/admin/realms${url}`, {
      method,
      headers: {
        authorization: `Bearer ${access_token}`,
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method}: ${response.status}`);
  };

  const user = (username: string, more: object = {}) => ({
    username,
    email: `${username}@corp.example`,
    emailVerified: true,
    firstName: username,
    lastName: 'Example',
    enabled: true,
    credentials: [{ type: 'password', value: password, temporary: false }],
    ...more,
  });

  const settings = (
    more: Partial<SignInProviderSettings> = {}
  ): SignInProviderSettings => ({
    name: 'Keycloak',
    issuer: `${base}/realms/${realm}`,
    clientId: 'tsuzunowa',
    emailDomains: ['corp.example'],
    emailTrust: 'verified-claim',
    confirmation: 'fresh-sign-in',
    twoStepMark: null,
    required: 'optional',
    signInAgainAfterDays: 7,
    ...more,
  });

  const post = (url: string, payload: object, bearer?: string) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      remoteAddress: `198.51.100.${++ip}`,
    });

  const goThrough = async (
    browser: Browser,
    username: string,
    purpose: string,
    challenge: string
  ) => {
    const started = await app.inject({
      method: 'GET',
      url: `${AUTH}/provider/start`,
      query: { purpose, challenge },
      remoteAddress: `198.51.100.${++ip}`,
    });
    const back = await browser.signIn(
      started.headers.location as string,
      username
    );
    const ended = await app.inject({
      method: 'GET',
      url: back.pathname + back.search,
      headers: { cookie: String(started.headers['set-cookie']).split(';')[0]! },
      remoteAddress: `198.51.100.${++ip}`,
    });
    const { hash } = new URL(ended.headers.location as string);
    return new URLSearchParams(hash.slice(1));
  };

  const createPair = () => {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
  };

  /** The status at the end, or what went wrong on the way. */
  const activate = async (next: SignInProviderSettings) => {
    const { verifier, challenge } = createPair();
    const { version } = await database
      .selectFrom('sign_in_provider')
      .select('version')
      .executeTakeFirstOrThrow();
    const draft = await post(
      `${ADMIN}/draft`,
      {
        settings: next,
        clientSecret,
        expectedVersion: version,
        challenge,
        currentPassword: 'password123',
      },
      token
    );
    expect(draft.statusCode).toBe(204);
    const end = await goThrough(
      new Browser(),
      'operator',
      'activate',
      challenge
    );
    const ticket = end.get('ticket');
    if (!ticket) return end.get('problem');
    const done = await post(`${ADMIN}/activate`, { ticket, verifier }, token);
    return done.statusCode;
  };

  const signIn = async (browser: Browser, username: string) => {
    const { verifier, challenge } = createPair();
    const end = await goThrough(browser, username, 'sign-in', challenge);
    expect(end.get('problem')).toBeNull();
    const ticket = end.get('ticket');
    return post(`${AUTH}/provider/complete`, { ticket, verifier });
  };

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'keycloak-test-'));
    config.web = { protocol: 'https', domain: 'app.example.test' };
    config.account.signInProvider.keyDirectory = directory;
    await app.ready();
    const operator = await createAccount({ email: 'operator@corp.example' });
    config.administration.operatorAccountIds = [operator.id];
    token = (await createDevice({ accountId: operator.id })).token;
    await admin('POST', '', {
      realm,
      enabled: true,
      sslRequired: 'none',
      clients: [
        {
          clientId: 'tsuzunowa',
          secret: clientSecret,
          publicClient: false,
          standardFlowEnabled: true,
          directAccessGrantsEnabled: false,
          redirectUris: [CALLBACK],
          attributes: { 'pkce.code.challenge.method': 'S256' },
        },
      ],
      users: [
        user('operator'),
        user('person'),
        user('unverified', { emailVerified: false }),
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await admin('DELETE', `/${realm}`).catch(() => undefined);
    config.web = original.web;
    config.administration.operatorAccountIds = original.operators;
    config.account.signInProvider.keyDirectory = original.keyDirectory;
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('connects, signs people in, and asks again before a change', async () => {
    expect(await activate(settings())).toBe(204);

    const browser = new Browser();
    const first = await signIn(browser, 'person');
    expect(first.json()).toMatchObject({
      type: 'success',
      account: { email: 'person@corp.example', name: 'person Example' },
    });
    // Keycloak remembers the person, so this asks for nothing.
    const again = await signIn(browser, 'person');
    expect(again.json().account.id).toBe(first.json().account.id);
    expect(browser.forms).toBe(1);

    const { verifier, challenge } = createPair();
    const end = await goThrough(browser, 'person', 'confirm', challenge);
    expect(browser.forms).toBe(2);
    const confirmed = await post(
      `${OWN}/confirm`,
      { ticket: end.get('ticket'), verifier, action: 'server-operators' },
      again.json().token
    );
    expect(confirmed.statusCode).toBe(200);
  }, 30_000);

  it('lets nobody in on an address that Keycloak has not checked', async () => {
    const response = await signIn(new Browser(), 'unverified');
    expect(response.statusCode).toBe(400);
  }, 30_000);

  it('is not connected when it does not show the second step', async () => {
    const twoStepMark = { claim: 'acr' as const, values: ['gold'] };
    expect(
      await activate(
        settings({ twoStepMark: { ...twoStepMark, request: null } })
      )
    ).toBe('two-step');
    // The connection from before still works.
    expect((await signIn(new Browser(), 'person')).statusCode).toBe(200);
  }, 30_000);
});
