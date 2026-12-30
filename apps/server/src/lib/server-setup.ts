import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { sql } from 'kysely';

import { AccountStatus, generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { SelectAccount } from '@colanode/server/data/schema';
import { generatePasswordHash } from '@colanode/server/lib/accounts';
import { setTransactionActor } from '@colanode/server/lib/change-actor';
import { config } from '@colanode/server/lib/config';
import {
  isAwaitingSetup,
  readWaiting,
  setupLinkEnabled,
} from '@colanode/server/lib/server-setup-state';

const hashToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

const createToken = () => {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
};

/**
 * Closes a new server until its first operator has registered. Returns the
 * link's secret to the one caller that created it, and to nobody after that.
 */
export const prepareSetup = async (): Promise<
  { state: 'created'; token: string } | { state: 'waiting' | 'open' }
> => {
  if (!setupLinkEnabled()) return { state: 'open' };
  const { token, hash } = createToken();
  // Of several servers that start together, the row lets one through.
  const created = await database
    .updateTable('server_setup')
    .set({ state: 'waiting', token_hash: hash })
    .where('id', '=', 1)
    .where('state', '=', 'new')
    .where((eb) => eb.not(eb.exists(eb.selectFrom('accounts').select('id'))))
    .returning('id')
    .executeTakeFirst();
  if (created) return { state: 'created', token };
  return { state: (await isAwaitingSetup()) ? 'waiting' : 'open' };
};

/** Replaces the link. Null when the server is not waiting for one. */
export const renewSetupToken = async (): Promise<string | null> => {
  const prepared = await prepareSetup();
  if (prepared.state === 'created') return prepared.token;
  if (prepared.state === 'open') return null;
  const { token, hash } = createToken();
  const renewed = await database
    .updateTable('server_setup')
    .set({ token_hash: hash })
    .where('id', '=', 1)
    .where('state', '=', 'waiting')
    .returning('id')
    .executeTakeFirst();
  return renewed ? token : null;
};

const matches = (token: string, hash: string | null) =>
  hash !== null &&
  timingSafeEqual(Buffer.from(hashToken(token)), Buffer.from(hash));

/**
 * Registers the first operator. Null when the link is wrong, was replaced or
 * has been used. Whoever can read the server's log runs the server, so the
 * account is active in every verification mode.
 */
export const completeSetup = async (input: {
  token: string;
  name: string;
  email: string;
  password: string;
}): Promise<SelectAccount | null> => {
  if (!setupLinkEnabled()) return null;
  // Hashing a password is expensive. Do it only for the right link.
  if (!matches(input.token, await readWaiting())) return null;
  const password = await generatePasswordHash(input.password);

  return database.transaction().execute(async (tx) => {
    // Of two people with the link, the second waits here and finds it used.
    await tx
      .selectFrom('server_setup')
      .select('id')
      .where('id', '=', 1)
      .forUpdate()
      .execute();
    // Nobody else can register in between, even on a server without this rule.
    await sql`LOCK TABLE accounts IN SHARE ROW EXCLUSIVE MODE`.execute(tx);
    if (!matches(input.token, await readWaiting(tx))) return null;

    await setTransactionActor(tx, { type: 'server', source: 'setup-link' });
    const account = await tx
      .insertInto('accounts')
      .values({
        id: generateId(IdType.Account),
        name: input.name,
        email: input.email.toLowerCase(),
        password,
        status: AccountStatus.Active,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('server_operators')
      .values({ account_id: account.id })
      .execute();
    await tx
      .updateTable('server_setup')
      .set({ state: 'done', token_hash: null, completed_at: new Date() })
      .where('id', '=', 1)
      .execute();
    return account;
  });
};

/**
 * Where people open the app. Without `web` in the configuration this comes from
 * the gateway settings that hosting/docker/release.yaml hands to the server.
 */
export const readWebAddress = (
  web: { protocol: string; domain: string } | undefined = config.web,
  env: NodeJS.ProcessEnv = process.env
): string => {
  if (web) return `${web.protocol}://${web.domain}`;
  // Several names are separated by a comma, spaces or both.
  const [site = ''] = (env.TSUZUNOWA_SITE_ADDRESS ?? '')
    .split(/[\s,]+/)
    .filter(Boolean);
  const plain = site.startsWith('http://');
  const name = site.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!name || name.startsWith(':') || name.includes('*'))
    return `http://localhost:${env.TSUZUNOWA_HTTP_PORT || '4000'}`;
  // An address with a port of its own already says everything.
  if (/:\d+$/.test(name)) return `${plain ? 'http' : 'https'}://${name}`;
  const port = plain ? env.TSUZUNOWA_HTTP_PORT : env.TSUZUNOWA_HTTPS_PORT;
  const usual = plain ? '80' : '443';
  return `${plain ? 'http' : 'https'}://${name}${
    port && port !== usual ? `:${port}` : ''
  }`;
};

const RENEW = 'node apps/server/dist/setup-link.js';

// The secret follows a "#". Browsers keep that part to themselves, so it does
// not reach the access log of a proxy on the way.
export const describeSetupLink = (token: string) => {
  const address = readWebAddress();
  return `
------------------------------------------------------------
This server has no accounts yet. Open this link to register
as its operator. It works once.

${address}/setup#token=${token}

If you open this server at another address, put that address
in place of ${address}
Until then nobody else can register. To replace the link, run
this in the server's container:
${RENEW}
------------------------------------------------------------
`;
};

export const describeWaiting = () => `
------------------------------------------------------------
This server is waiting for its operator to register. The link
is in an earlier log. To get a new one, run this in the
server's container:
${RENEW}
------------------------------------------------------------
`;

/**
 * Written as it is and not through the logger, so that the link can be read and
 * copied, and is there at every logging level.
 */
export const announceSetup = async () => {
  const setup = await prepareSetup();
  if (setup.state === 'created')
    process.stdout.write(describeSetupLink(setup.token));
  if (setup.state === 'waiting') process.stdout.write(describeWaiting());
};
