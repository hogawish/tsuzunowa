import { timingSafeEqual } from 'node:crypto';

import {
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
} from 'openid-client';

import type {
  ProviderProblem,
  ProviderPurpose,
  ProviderTicketInput,
  SignInProviderSettings,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import {
  callbackUrl,
  usesHttps,
  webOrigin,
} from '@colanode/server/lib/sign-in-provider/address';
import {
  buildSignInAddress,
  connectProvider,
  logProviderFailure,
  type ProviderPerson,
  readPerson,
  type Request,
} from '@colanode/server/lib/sign-in-provider/client';
import {
  createSecret,
  decryptClientSecret,
  hashSecret,
} from '@colanode/server/lib/sign-in-provider/secret';

const REQUEST_SECONDS = 10 * 60;
const TICKET_SECONDS = 60;
const PREFIX = 'sign-in-provider';

/** Which settings a sign-in uses: the active ones, or a draft being tried. */
export type Connection =
  | { type: 'active'; connectionId: string }
  | { type: 'draft'; version: number };

type StoredRequest = Request & {
  purpose: ProviderPurpose;
  challenge: string;
  port?: number;
  browserHash: string;
  connection: Connection;
  startedAt: number;
};

export type Ticket = {
  purpose: ProviderPurpose;
  challenge: string;
  person: ProviderPerson;
  connection: Connection;
};

const requestKey = (state: string) => `${PREFIX}:request:${hashSecret(state)}`;
const ticketKey = (ticket: string) => `${PREFIX}:ticket:${hashSecret(ticket)}`;

/** One use: reading and removing are one step. */
export const takeOnce = async <T>(key: string): Promise<T | null> => {
  const stored = await redis.getDel(key);
  return stored ? (JSON.parse(stored) as T) : null;
};

export const keepFor = (key: string, value: unknown, seconds: number) =>
  redis.set(key, JSON.stringify(value), {
    expiration: { type: 'EX', value: seconds },
  });

/**
 * An operator who confirmed the draft with their current way of signing in.
 * Without this record nobody can start a sign-in with a draft.
 */
export type PendingActivation = {
  accountId: string;
  deviceId: string;
  draftVersion: number;
  /** What was active when the operator pressed the button. */
  version: number;
};
export const activationKey = (challenge: string) =>
  `${PREFIX}:activation:${challenge}`;

const readConnection = async (
  purpose: ProviderPurpose,
  challenge: string
): Promise<{
  connection: Connection;
  settings: SignInProviderSettings;
  secret: string;
} | null> => {
  const row = await database
    .selectFrom('sign_in_provider')
    .selectAll()
    .where('id', '=', 1)
    .executeTakeFirstOrThrow();
  if (purpose !== 'activate')
    return row.active && row.secret && row.connection_id
      ? {
          connection: { type: 'active', connectionId: row.connection_id },
          settings: row.active,
          secret: row.secret,
        }
      : null;
  const stored = await redis.get(activationKey(challenge));
  const pending = stored && (JSON.parse(stored) as PendingActivation);
  return pending &&
    row.draft &&
    row.draft_secret &&
    row.draft_version === pending.draftVersion
    ? {
        connection: { type: 'draft', version: row.draft_version },
        settings: row.draft,
        secret: row.draft_secret,
      }
    : null;
};

const isSameConnection = (one: Connection, other: Connection) =>
  one.type === 'active'
    ? other.type === 'active' && one.connectionId === other.connectionId
    : other.type === 'draft' && one.version === other.version;

const open = async ({
  connection,
  settings,
  secret,
}: NonNullable<Awaited<ReturnType<typeof readConnection>>>) =>
  connectProvider(
    {
      issuer: settings.issuer,
      clientId: settings.clientId,
      clientSecret: await decryptClientSecret(secret, settings),
    },
    connection.type === 'active'
      ? `${connection.connectionId}:${hashSecret(secret)}`
      : undefined
  );

// Every sign-in has a cookie of its own, so two tabs do not disturb each other.
const cookieName = (state: string) =>
  `${usesHttps() ? '__Host-' : ''}tsuzunowa-sign-in-${hashSecret(state).slice(0, 16)}`;

const writeCookie = (name: string, value: string, seconds: number) =>
  [
    `${name}=${value}`,
    'Path=/',
    `Max-Age=${seconds}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(usesHttps() ? ['Secure'] : []),
  ].join('; ');

const readCookie = (header: string | undefined, name: string) => {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name)
      return part.slice(at + 1).trim();
  }
  return null;
};

/**
 * Where the browser goes at the end: a page of the web app, or the desktop app
 * waiting on this computer. No request can name another place.
 */
export const backTo = (
  app: { port?: number; challenge: string } | null,
  values: { ticket: string } | { problem: ProviderProblem }
) => {
  const port = app?.port;
  const query = new URLSearchParams({
    ...values,
    // Not a secret. Of several open tabs, the one that started this takes it.
    ...(app && port === undefined && { for: app.challenge }),
  }).toString();
  return port === undefined
    ? // Browsers keep the part after "#" to themselves.
      `${webOrigin()}/auth/provider#${query}`
    : `http://127.0.0.1:${port}/?${query}`;
};

export type Redirect = { location: string; cookie?: string };

export const startSignIn = async (input: {
  purpose: ProviderPurpose;
  challenge: string;
  port?: number;
}): Promise<Redirect | null> => {
  const { purpose, challenge, port } = input;
  const found = await readConnection(purpose, challenge);
  if (!found) return null;
  try {
    const configuration = await open(found);
    const { settings, connection } = found;
    const browser = createSecret();
    const request: StoredRequest = {
      purpose,
      challenge,
      port,
      connection,
      state: randomState(),
      nonce: randomNonce(),
      codeVerifier: randomPKCECodeVerifier(),
      browserHash: hashSecret(browser),
      // Trying a draft asks for it too. Otherwise a provider that cannot do it
      // would be found out only when an operator needs it.
      fresh:
        settings.confirmation === 'fresh-sign-in' &&
        (purpose === 'confirm' || purpose === 'activate'),
      startedAt: Date.now(),
    };
    const address = await buildSignInAddress(
      configuration,
      settings,
      callbackUrl(),
      request
    );
    await keepFor(requestKey(request.state), request, REQUEST_SECONDS);
    return {
      location: address.toString(),
      cookie: writeCookie(cookieName(request.state), browser, REQUEST_SECONDS),
    };
  } catch (error) {
    logProviderFailure('start', error);
    return { location: backTo(input, { problem: 'unavailable' }) };
  }
};

export const finishSignIn = async (input: {
  /** Everything after the "?" of the address the browser came back to. */
  query: string;
  cookies: string | undefined;
}): Promise<Redirect> => {
  const parameters = new URLSearchParams(input.query);
  const state = parameters.get('state') ?? '';
  const request = state
    ? await takeOnce<StoredRequest>(requestKey(state))
    : null;
  if (!request) return { location: backTo(null, { problem: 'expired' }) };
  const name = cookieName(state);
  const cookie = writeCookie(name, '', 0);
  const end = (values: { ticket: string } | { problem: ProviderProblem }) => ({
    location: backTo(request, values),
    cookie,
  });

  // Somebody else may have started this and sent the address on.
  const browser = readCookie(input.cookies, name);
  if (
    !browser ||
    !timingSafeEqual(
      Buffer.from(hashSecret(browser)),
      Buffer.from(request.browserHash)
    )
  )
    return end({ problem: 'expired' });

  const found = await readConnection(request.purpose, request.challenge);
  if (!found || !isSameConnection(found.connection, request.connection))
    return end({ problem: 'expired' });
  try {
    const answer = new URL(callbackUrl());
    answer.search = input.query;
    const person = await readPerson(
      await open(found),
      found.settings,
      answer,
      request
    );
    if ('problem' in person) return end({ problem: person.problem });
    const ticket = createSecret();
    const stored: Ticket = {
      purpose: request.purpose,
      challenge: request.challenge,
      connection: request.connection,
      person,
    };
    await keepFor(ticketKey(ticket), stored, TICKET_SECONDS);
    return end({ ticket });
  } catch (error) {
    logProviderFailure('finish', error);
    const answer = (error as { error?: unknown } | null)?.error;
    return end({
      problem: answer === 'access_denied' ? 'cancelled' : 'failed',
    });
  }
};

/** Only the app that started a sign-in knows the secret that goes with it. */
export const takeTicket = async (
  { ticket, verifier }: ProviderTicketInput,
  purpose: ProviderPurpose
): Promise<Ticket | null> => {
  const stored = await takeOnce<Ticket>(ticketKey(ticket));
  if (!stored || stored.purpose !== purpose) return null;
  return timingSafeEqual(
    Buffer.from(hashSecret(verifier)),
    Buffer.from(stored.challenge)
  )
    ? stored
    : null;
};
