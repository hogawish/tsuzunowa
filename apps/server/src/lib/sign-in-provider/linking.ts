import { randomUUID } from 'node:crypto';

import { type Transaction, sql } from 'kysely';

import {
  AccountStatus,
  generateId,
  IdType,
  type ProviderChangeAction,
  type SignInProviderSettings,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type {
  DatabaseSchema,
  SelectAccount,
} from '@colanode/server/data/schema';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import type { ProviderPerson } from '@colanode/server/lib/sign-in-provider/client';
import type { Ticket } from '@colanode/server/lib/sign-in-provider/flow';
import {
  type ActiveProvider,
  holdActiveProvider,
  isOrganizationAddress,
} from '@colanode/server/lib/sign-in-provider/settings';

type Tx = Transaction<DatabaseSchema>;

export type SignInResult =
  | { type: 'account'; account: SelectAccount; connectionId: string }
  /** The owner of this account has to confirm once that it is theirs. */
  | { type: 'confirm'; account: SelectAccount }
  /** Only a server operator can tell whether the account is theirs. */
  | { type: 'ask-operator' }
  | { type: 'pending' }
  | { type: 'suspended' }
  | { type: 'not-allowed' }
  | { type: 'expired' };

export const recordProviderChange = (
  tx: Tx,
  entry: {
    action: ProviderChangeAction;
    actorId: string | null;
    subjectId?: string | null;
    fields?: string[];
  }
) =>
  tx
    .insertInto('sign_in_provider_audit')
    .values({
      action: entry.action,
      actor_account_id: entry.actorId,
      subject_account_id: entry.subjectId ?? null,
      fields: JSON.stringify(entry.fields ?? []),
    })
    .execute();

/** Whether the address really is this person's. */
export const isTrustedAddress = (
  settings: SignInProviderSettings,
  person: ProviderPerson
): person is ProviderPerson & { email: string } =>
  !!person.email &&
  (settings.emailTrust === 'verified-claim'
    ? person.emailVerified
    : isOrganizationAddress(settings, person.email));

/** The provider that a ticket was made with, if it is still the active one. */
export const holdTicketProvider = async (
  tx: Tx,
  { connection }: Pick<Ticket, 'connection'>
): Promise<ActiveProvider | null> => {
  const provider = await holdActiveProvider(tx);
  return provider &&
    connection.type === 'active' &&
    connection.connectionId === provider.connectionId
    ? provider
    : null;
};

export const findLinkedAccountId = async (
  tx: Tx,
  { issuer, subject }: ProviderPerson
) =>
  (
    await tx
      .selectFrom('account_identities')
      .select('account_id')
      .where('issuer', '=', issuer)
      .where('subject', '=', subject)
      .executeTakeFirst()
  )?.account_id ?? null;

/** False when either side already belongs to somebody else. */
export const linkPerson = async (
  tx: Tx,
  input: {
    accountId: string;
    person: ProviderPerson;
    connectionId: string;
    actorId: string | null;
    signedInAt?: Date;
  }
): Promise<boolean> => {
  const { accountId, person, connectionId, actorId } = input;
  const now = new Date();
  const linked = await tx
    .insertInto('account_identities')
    .values({
      account_id: accountId,
      issuer: person.issuer,
      subject: person.subject,
      stable_id: person.stableId,
      linked_at: now,
      linked_by: actorId,
      last_sign_in_at: input.signedInAt ?? now,
      last_connection_id: connectionId,
    })
    .onConflict((oc) => oc.doNothing())
    .returning('account_id')
    .executeTakeFirst();
  if (!linked) return false;
  await recordProviderChange(tx, {
    action: 'linked',
    actorId,
    subjectId: accountId,
  });
  return true;
};

/** Notes that the provider let this person in just now. */
export const noteProviderSignIn = (
  tx: Tx,
  person: ProviderPerson,
  connectionId: string
) =>
  tx
    .updateTable('account_identities')
    .set({
      stable_id: person.stableId,
      last_sign_in_at: new Date(),
      last_connection_id: connectionId,
    })
    .where('issuer', '=', person.issuer)
    .where('subject', '=', person.subject)
    .execute();

const REQUEST_MS = 7 * 24 * 60 * 60 * 1000;
export const oldestLinkRequest = () => new Date(Date.now() - REQUEST_MS);

/** Somebody the provider let in waits for an operator. Changes no account. */
export const requestLink = async (
  tx: Tx,
  input: ProviderPerson & {
    email: string;
    trusted: boolean;
    connectionId: string;
  }
) => {
  await tx
    .deleteFrom('account_link_requests')
    .where('requested_at', '<', oldestLinkRequest())
    .execute();
  const values = {
    stable_id: input.stableId,
    name: input.name,
    email: input.email,
    email_trusted: input.trusted,
    connection_id: input.connectionId,
    requested_at: new Date(),
  };
  await tx
    .insertInto('account_link_requests')
    .values({
      id: randomUUID(),
      issuer: input.issuer,
      subject: input.subject,
      ...values,
    })
    .onConflict((oc) => oc.columns(['issuer', 'subject']).doUpdateSet(values))
    .execute();
};

const readForUpdate = (tx: Tx, accountId: string) =>
  tx
    .selectFrom('accounts')
    .selectAll()
    .where('id', '=', accountId)
    .forUpdate()
    .executeTakeFirst();

/** Nobody has ever signed in to it: no password, no Google, no provider. */
const isOnlyInvited = async (tx: Tx, account: SelectAccount) =>
  account.status === AccountStatus.Pending &&
  !account.password &&
  !account.attributes?.googleId &&
  !(await tx
    .selectFrom('account_identities')
    .select('account_id')
    .where('account_id', '=', account.id)
    .limit(1)
    .executeTakeFirst());

const isLinkedTo = async (tx: Tx, accountId: string, issuer: string) =>
  !!(await tx
    .selectFrom('account_identities')
    .select('account_id')
    .where('account_id', '=', accountId)
    .where('issuer', '=', issuer)
    .executeTakeFirst());

/**
 * Decides which account a person from the provider signs in to. An address
 * alone never opens an account that somebody has already used.
 */
export const resolvePerson = (ticket: Ticket): Promise<SignInResult> =>
  database.transaction().execute(async (tx) => {
    const provider = await holdTicketProvider(tx, ticket);
    if (!provider) return { type: 'expired' };
    const { settings, connectionId } = provider;
    const { person } = ticket;
    const manual = (await readAccountVerificationMode(tx)) === 'manual';
    const trusted = isTrustedAddress(settings, person);

    const linkedId = await findLinkedAccountId(tx, person);
    if (linkedId) {
      const account = await readForUpdate(tx, linkedId);
      if (!account) return { type: 'not-allowed' };
      if (account.status === AccountStatus.Suspended)
        return { type: 'suspended' };
      let active: SelectAccount = account;
      if (account.status !== AccountStatus.Active) {
        // Registered while approval was needed, which it no longer is.
        if (manual || !trusted) return { type: 'pending' };
        active = await tx
          .updateTable('accounts')
          .set({ status: AccountStatus.Active, updated_at: new Date() })
          .where('id', '=', account.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      }
      await noteProviderSignIn(tx, person, connectionId);
      return { type: 'account', account: active, connectionId };
    }

    if (!person.email) return { type: 'not-allowed' };
    const matches = await tx
      .selectFrom('accounts')
      .selectAll()
      .where(sql<string>`lower(email)`, '=', person.email)
      .orderBy('id')
      .limit(2)
      .forUpdate()
      .execute();
    const askOperator = async (): Promise<SignInResult> => {
      await requestLink(tx, {
        ...person,
        email: person.email!,
        trusted,
        connectionId,
      });
      return { type: 'ask-operator' };
    };
    if (matches.length > 1) return askOperator();

    const found = matches[0];
    if (found) {
      if (await isLinkedTo(tx, found.id, person.issuer)) return askOperator();
      if (await isOnlyInvited(tx, found)) {
        // An invitation can come with access to workspaces. It takes more than
        // an address that the provider did not check.
        if (
          !person.emailVerified ||
          !trusted ||
          !isOrganizationAddress(settings, person.email)
        )
          return askOperator();
        const account = await tx
          .updateTable('accounts')
          .set({
            name: person.name ?? found.name,
            status: manual ? AccountStatus.Unverified : AccountStatus.Active,
            attributes: JSON.stringify({
              ...found.attributes,
              emailVerified: true,
            }),
            updated_at: new Date(),
          })
          .where('id', '=', found.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await linkPerson(tx, {
          accountId: account.id,
          person,
          connectionId,
          actorId: account.id,
        });
        return manual
          ? { type: 'pending' }
          : { type: 'account', account, connectionId };
      }
      // Whoever holds only the address does not learn more than this.
      return found.status === AccountStatus.Active &&
        (found.password || found.attributes?.googleId)
        ? { type: 'confirm', account: found }
        : askOperator();
    }

    if (!trusted) return { type: 'not-allowed' };
    const account = await tx
      .insertInto('accounts')
      .values({
        id: generateId(IdType.Account),
        name: person.name ?? person.email.slice(0, person.email.indexOf('@')),
        email: person.email,
        avatar: null,
        password: null,
        status: manual ? AccountStatus.Unverified : AccountStatus.Active,
        attributes: JSON.stringify(
          person.emailVerified ? { emailVerified: true } : {}
        ),
        created_at: new Date(),
      })
      .onConflict((oc) => oc.column('email').doNothing())
      .returningAll()
      .executeTakeFirst();
    // Somebody registered the address at the same moment.
    if (!account) return { type: 'expired' };
    await linkPerson(tx, {
      accountId: account.id,
      person,
      connectionId,
      actorId: account.id,
    });
    return manual
      ? { type: 'pending' }
      : { type: 'account', account, connectionId };
  });
