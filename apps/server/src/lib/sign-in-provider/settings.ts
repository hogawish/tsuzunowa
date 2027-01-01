import type { Kysely, Transaction } from 'kysely';

import {
  AccountStatus,
  type ProviderRequirement,
  type SignInProviderSettings,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  isServerOperator,
  readServerOperatorIds,
} from '@colanode/server/lib/server-operators';
import type { SignInMethod } from '@colanode/server/types/accounts';

type Db = Kysely<DatabaseSchema>;

export type ActiveProvider = {
  settings: SignInProviderSettings;
  connectionId: string;
};

export type StoredSession = {
  sign_in_method: SignInMethod | null;
  provider_connection_id: string | null;
  provider_confirmed_at: Date | null;
  expires_at: Date | null;
};

const DAY_MS = 86_400_000;

/** Null on a server that has no sign-in provider. */
export const readActiveProvider = async (
  db: Db = database
): Promise<ActiveProvider | null> => {
  const row = await db
    .selectFrom('sign_in_provider')
    .select(['active', 'connection_id'])
    .where('id', '=', 1)
    .executeTakeFirst();
  return row?.active && row.connection_id
    ? { settings: row.active, connectionId: row.connection_id }
    : null;
};

/** The same, held until the transaction ends. */
export const holdActiveProvider = async (tx: Transaction<DatabaseSchema>) => {
  await tx
    .selectFrom('sign_in_provider')
    .select('id')
    .where('id', '=', 1)
    .forShare()
    .execute();
  return readActiveProvider(tx);
};

export const isOrganizationAddress = (
  { emailDomains }: Pick<SignInProviderSettings, 'emailDomains'>,
  email: string
) =>
  emailDomains.includes(email.slice(email.lastIndexOf('@') + 1).toLowerCase());

type Person = { email: string; isOperator: boolean; isLinked: boolean };

/** The one rule for who may only sign in through the provider. */
export const isRequired = (
  settings: Pick<SignInProviderSettings, 'emailDomains'> & {
    required: ProviderRequirement;
  },
  person: Person
): boolean => {
  switch (settings.required) {
    case 'optional':
      return false;
    case 'operators':
      return person.isOperator;
    case 'organization':
      return (
        person.isOperator ||
        person.isLinked ||
        isOrganizationAddress(settings, person.email)
      );
    case 'everyone':
      return true;
  }
};

/**
 * What an address alone tells. For entrances that must not reveal whether an
 * account exists: it is asked before any account is looked for.
 */
export const isAddressRequired = (
  provider: ActiveProvider | null,
  email: string
) =>
  !!provider &&
  isRequired(provider.settings, { email, isOperator: false, isLinked: false });

const isRecent = (settings: SignInProviderSettings, at: Date | null) =>
  !!at &&
  (settings.signInAgainAfterDays === null ||
    Date.now() - at.getTime() < settings.signInAgainAfterDays * DAY_MS);

/** Whether the session itself shows that the provider let this person in. */
const isConfirmed = (
  { settings, connectionId }: ActiveProvider,
  session: StoredSession
) =>
  session.provider_connection_id === connectionId &&
  isRecent(settings, session.provider_confirmed_at);

const hasEnded = ({ expires_at }: StoredSession) =>
  !!expires_at && expires_at.getTime() <= Date.now();

// A link from the server is the way in when the provider cannot be used. Such
// a session ends by itself, and one without an end is not such a session.
const isServerLink = (session: StoredSession) =>
  session.sign_in_method === 'server-link' && !!session.expires_at;

export const requiresProvider = async (
  account: { id: string; email: string },
  provider: ActiveProvider | null,
  db: Db = database
): Promise<boolean> => {
  if (!provider || provider.settings.required === 'optional') return false;
  if (isAddressRequired(provider, account.email)) return true;
  if (await isServerOperator(account.id, db)) return true;
  if (provider.settings.required !== 'organization') return false;
  const identity = await db
    .selectFrom('account_identities')
    .select('account_id')
    .where('account_id', '=', account.id)
    .where('issuer', '=', provider.settings.issuer)
    .executeTakeFirst();
  return !!identity;
};

/** Whether a session may be used. Asked again with every request. */
export const acceptsSession = async (
  account: { id: string; email: string },
  session: StoredSession,
  provider: ActiveProvider | null,
  db: Db = database
): Promise<boolean> => {
  if (hasEnded(session)) return false;
  if (!provider || provider.settings.required === 'optional') return true;
  if (isConfirmed(provider, session)) return true;
  if (isServerLink(session) && (await isServerOperator(account.id, db)))
    return true;
  return !(await requiresProvider(account, provider, db));
};

/**
 * Whether the keys of this person rest. They work again once the person has
 * signed in through the provider.
 */
export const areKeysPaused = async (
  tx: Transaction<DatabaseSchema>,
  accountId: string
): Promise<boolean> => {
  const provider = await readActiveProvider(tx);
  if (!provider || provider.settings.required === 'optional') return false;
  const account = await tx
    .selectFrom('accounts')
    .leftJoin('account_identities as identity', (join) =>
      join
        .onRef('identity.account_id', '=', 'accounts.id')
        .on('identity.issuer', '=', provider.settings.issuer)
    )
    .select([
      'accounts.id',
      'accounts.email',
      'identity.last_sign_in_at',
      'identity.last_connection_id',
    ])
    .where('accounts.id', '=', accountId)
    .executeTakeFirst();
  if (!account) return true;
  if (
    account.last_connection_id === provider.connectionId &&
    isRecent(provider.settings, account.last_sign_in_at)
  )
    return false;
  return requiresProvider(account, provider, tx);
};

/** Of these sessions, the ones that may no longer be used. */
export const findEndedSessions = async (
  deviceIds: string[]
): Promise<Set<string>> => {
  const ended = new Set(deviceIds);
  if (deviceIds.length === 0) return ended;
  const provider = await readActiveProvider();
  const rows = await database
    .selectFrom('devices')
    .innerJoin('accounts', 'accounts.id', 'devices.account_id')
    .leftJoin('account_identities as identity', (join) =>
      join
        .onRef('identity.account_id', '=', 'accounts.id')
        .on('identity.issuer', '=', provider?.settings.issuer ?? '')
    )
    .select([
      'devices.id',
      'devices.sign_in_method',
      'devices.provider_connection_id',
      'devices.provider_confirmed_at',
      'devices.expires_at',
      'accounts.id as account_id',
      'accounts.email',
      'identity.subject',
    ])
    .where('devices.id', 'in', deviceIds)
    .execute();
  const operators = new Set(
    provider && provider.settings.required !== 'optional'
      ? await readServerOperatorIds()
      : []
  );
  for (const row of rows) {
    if (hasEnded(row)) continue;
    if (
      !provider ||
      (isServerLink(row) && operators.has(row.account_id)) ||
      isConfirmed(provider, row) ||
      !isRequired(provider.settings, {
        email: row.email,
        isOperator: operators.has(row.account_id),
        isLinked: row.subject !== null,
      })
    )
      ended.delete(row.id);
  }
  return ended;
};

/** What saving a requirement would do to people. */
export const previewRequirement = async (
  next: Pick<
    SignInProviderSettings,
    'required' | 'emailDomains' | 'signInAgainAfterDays'
  >
) => {
  const provider = await readActiveProvider();
  const operators = new Set(await readServerOperatorIds());
  const accounts = await database
    .selectFrom('accounts')
    .leftJoin('account_identities as identity', (join) =>
      join
        .onRef('identity.account_id', '=', 'accounts.id')
        .on('identity.issuer', '=', provider?.settings.issuer ?? '')
    )
    .select([
      'accounts.id',
      'accounts.email',
      'identity.last_sign_in_at',
      'identity.last_connection_id',
    ])
    .where('accounts.status', '=', AccountStatus.Active)
    .execute();
  const required = accounts.filter((account) =>
    isRequired(next, {
      email: account.email,
      isOperator: operators.has(account.id),
      isLinked: account.last_connection_id !== null,
    })
  );
  const after = provider && {
    ...provider,
    settings: { ...provider.settings, ...next },
  };
  const isCurrent = (at: Date | null, connectionId: string | null) =>
    !!after &&
    connectionId === after.connectionId &&
    isRecent(after.settings, at);
  const ids = new Set(required.map((account) => account.id));
  const resting = new Set(
    required
      .filter(
        (account) =>
          !isCurrent(account.last_sign_in_at, account.last_connection_id)
      )
      .map((account) => account.id)
  );
  const devices = await database
    .selectFrom('devices')
    .select([
      'account_id',
      'sign_in_method',
      'provider_connection_id',
      'provider_confirmed_at',
      'expires_at',
    ])
    .execute();
  let keys = 0;
  for (const table of ['agent_keys', 'agent_management_keys'] as const)
    keys += (
      await database
        .selectFrom(table)
        .select('account_id')
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', new Date())
        .execute()
    ).filter((key) => resting.has(key.account_id)).length;
  return {
    people: required.length,
    notLinked: required.filter((account) => account.last_connection_id === null)
      .length,
    sessions: devices.filter(
      (device) =>
        ids.has(device.account_id) &&
        !hasEnded(device) &&
        !isServerLink(device) &&
        !isCurrent(device.provider_confirmed_at, device.provider_connection_id)
    ).length,
    keys,
  };
};
