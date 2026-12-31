import { sql, type Transaction } from 'kysely';

import { AccountStatus, type ProviderLinkRequest } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { isPasswordConfirmed } from '@colanode/server/lib/accounts';
import {
  isServerOperator,
  readServerOperatorIds,
} from '@colanode/server/lib/server-operators';
import type { ProviderPerson } from '@colanode/server/lib/sign-in-provider/client';
import {
  findLinkedAccountId,
  linkPerson,
  oldestLinkRequest,
  recordProviderChange,
} from '@colanode/server/lib/sign-in-provider/linking';
import type { ActiveProvider } from '@colanode/server/lib/sign-in-provider/settings';

type Tx = Transaction<DatabaseSchema>;

const SHOWN = 50;

/** Who waits, with the accounts here that have the same address. */
export const readLinkRequests = async (): Promise<ProviderLinkRequest[]> => {
  const requests = await database
    .selectFrom('account_link_requests as request')
    .innerJoin('sign_in_provider as provider', (join) =>
      join.onRef('provider.connection_id', '=', 'request.connection_id')
    )
    .select([
      'request.id',
      'request.issuer',
      'request.name',
      'request.email',
      'request.email_trusted',
      'request.requested_at',
    ])
    .where('request.requested_at', '>=', oldestLinkRequest())
    .orderBy('request.requested_at')
    .limit(SHOWN)
    .execute();
  if (requests.length === 0) return [];
  const accounts = await database
    .selectFrom('accounts')
    .leftJoin('account_identities as identity', (join) =>
      join
        .onRef('identity.account_id', '=', 'accounts.id')
        .on('identity.issuer', '=', requests[0]!.issuer)
    )
    .select([
      'accounts.id',
      'accounts.name',
      'accounts.email',
      'accounts.status',
      'identity.linked_at',
      sql<boolean>`accounts.password IS NULL
        OR coalesce((accounts.attributes->>'emailVerified')::boolean, false)
        OR EXISTS (SELECT 1 FROM account_approval_audit AS audit
          WHERE audit.target_account_id = accounts.id)`.as('confirmed'),
    ])
    .where(
      sql<string>`lower(accounts.email)`,
      'in',
      requests.map(({ email }) => email)
    )
    .where('accounts.status', '!=', AccountStatus.Suspended)
    .orderBy('accounts.id')
    .execute();
  const operators = await readServerOperatorIds();
  const shown = requests.map(
    ({ id, name, email, email_trusted, requested_at }) => ({
      id,
      name,
      email,
      isTrusted: email_trusted,
      requestedAt: requested_at.toISOString(),
      accounts: accounts
        .filter((account) => account.email.toLowerCase() === email)
        .map((account) => ({
          id: account.id,
          name: account.name,
          email: account.email,
          isConfirmed:
            account.status === AccountStatus.Active && account.confirmed,
          isLinked: account.linked_at !== null,
          isOperator: operators.includes(account.id),
        })),
    })
  );
  // Nothing can be done about an address without an account that is in use.
  return shown.filter((request) => request.accounts.length > 0);
};

/**
 * Null when what the operator saw is no longer so. An operator's own account is
 * not handed out: whoever is connected to it could manage the whole server.
 */
export const approveLinkRequest = async (
  tx: Tx,
  input: {
    id: string;
    accountId: string;
    actorId: string;
    /** Takes the account from the sign-in it is connected to now. */
    replace: boolean;
    provider: ActiveProvider;
  }
): Promise<{ removedDevices: { id: string }[] } | 'operator' | null> => {
  const { id, accountId, actorId, replace, provider } = input;
  const { connectionId } = provider;
  const request = await tx
    .selectFrom('account_link_requests')
    .selectAll()
    .where('id', '=', id)
    .where('connection_id', '=', connectionId)
    .where('requested_at', '>=', oldestLinkRequest())
    .forUpdate()
    .executeTakeFirst();
  if (!request) return null;
  const account = await tx
    .selectFrom('accounts')
    .selectAll()
    .where('id', '=', accountId)
    .where(sql<string>`lower(email)`, '=', request.email)
    .where('status', '!=', AccountStatus.Suspended)
    .forUpdate()
    .executeTakeFirst();
  if (!account) return null;
  if (await isServerOperator(accountId, tx)) return 'operator';
  const person: ProviderPerson = {
    issuer: request.issuer,
    subject: request.subject,
    stableId: request.stable_id,
    name: request.name,
    email: request.email,
    emailVerified: false,
  };
  if (await findLinkedAccountId(tx, person)) return null;

  const earlier = await tx
    .selectFrom('account_identities')
    .select('subject')
    .where('account_id', '=', accountId)
    .where('issuer', '=', request.issuer)
    .executeTakeFirst();
  if (!!earlier !== replace) return null;
  if (earlier) {
    await tx
      .deleteFrom('account_identities')
      .where('account_id', '=', accountId)
      .where('issuer', '=', request.issuer)
      .execute();
    await recordProviderChange(tx, {
      action: 'unlinked',
      actorId,
      subjectId: accountId,
    });
  }

  await tx.deleteFrom('account_link_requests').where('id', '=', id).execute();

  // Whoever set a password that nobody has confirmed may be somebody else.
  const unconfirmed =
    account.status !== AccountStatus.Active ||
    (!!account.password && !(await isPasswordConfirmed(tx, account)));
  const { googleId: _googleId, ...attributes } = account.attributes ?? {};
  if (unconfirmed)
    await tx
      .updateTable('accounts')
      .set({
        status: AccountStatus.Active,
        password: null,
        attributes: JSON.stringify({ ...attributes, emailVerified: true }),
        updated_at: new Date(),
      })
      .where('id', '=', accountId)
      .execute();
  const removed =
    unconfirmed || earlier
      ? await tx
          .deleteFrom('devices')
          .where('account_id', '=', accountId)
          .returning('id')
          .execute()
      : [];
  if (
    !(await linkPerson(tx, {
      accountId,
      person,
      connectionId,
      actorId,
      signedInAt: request.requested_at,
    }))
  )
    throw new Error('The account was connected at the same moment.');
  return { removedDevices: removed };
};

export const declineLinkRequest = (id: string) =>
  database.deleteFrom('account_link_requests').where('id', '=', id).execute();
