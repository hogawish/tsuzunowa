import { randomUUID } from 'node:crypto';

import type { Transaction } from 'kysely';

import {
  AccountStatus,
  type SignInProviderOverview,
  type SignInProviderSettings,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  callbackUrl,
  isSafeAddress,
  startUrl,
  webOrigin,
} from '@colanode/server/lib/sign-in-provider/address';
import {
  activationKey,
  keepFor,
  type PendingActivation,
  takeOnce,
  type Ticket,
} from '@colanode/server/lib/sign-in-provider/flow';
import {
  findLinkedAccountId,
  linkPerson,
  noteProviderSignIn,
  recordProviderChange,
} from '@colanode/server/lib/sign-in-provider/linking';
import { readLinkRequests } from '@colanode/server/lib/sign-in-provider/requests';
import {
  canStoreClientSecret,
  encryptClientSecret,
} from '@colanode/server/lib/sign-in-provider/secret';
import type { AccountContext } from '@colanode/server/types/api';

type Tx = Transaction<DatabaseSchema>;

const ACTIVATION_SECONDS = 10 * 60;
const HISTORY = 20;

const lockRow = (tx: Tx) =>
  tx
    .selectFrom('sign_in_provider')
    .selectAll()
    .where('id', '=', 1)
    .forUpdate()
    .executeTakeFirstOrThrow();

export const findObstacle = (): SignInProviderOverview['obstacle'] =>
  !isSafeAddress(callbackUrl())
    ? 'not-https'
    : !canStoreClientSecret()
      ? 'no-key'
      : null;

const isSame = (one: unknown, other: unknown) =>
  JSON.stringify(one) === JSON.stringify(other);

// The order of the keys in jsonb is not the order they were written in.
const sameMark = (
  one: SignInProviderSettings['twoStepMark'],
  other: SignInProviderSettings['twoStepMark']
) =>
  (!one && !other) ||
  (!!one &&
    !!other &&
    one.request === other.request &&
    one.claim === other.claim &&
    isSame(one.values, other.values));

const changedFields = (
  before: SignInProviderSettings | null,
  after: SignInProviderSettings
) =>
  (Object.keys(after) as (keyof SignInProviderSettings)[]).filter((key) =>
    key === 'twoStepMark'
      ? !before || !sameMark(before.twoStepMark, after.twoStepMark)
      : !isSame(before?.[key], after[key])
  );

/**
 * Keeps settings to be tried. Nobody signs in with them until the operator has
 * done so once, from the same device.
 */
export const saveDraft = async (
  tx: Tx,
  input: {
    settings: SignInProviderSettings;
    clientSecret: string | undefined;
    expectedVersion: number;
  }
): Promise<{ draftVersion: number } | 'stale' | 'no-secret'> => {
  const { settings, clientSecret, expectedVersion } = input;
  const row = await lockRow(tx);
  if (row.version !== expectedVersion) return 'stale';
  const secret = clientSecret
    ? await encryptClientSecret(clientSecret, settings)
    : row.active?.issuer === settings.issuer &&
        row.active.clientId === settings.clientId
      ? row.secret
      : null;
  if (!secret) return 'no-secret';
  const draftVersion = row.draft_version + 1;
  await tx
    .updateTable('sign_in_provider')
    .set({
      draft: JSON.stringify(settings),
      draft_secret: secret,
      draft_version: draftVersion,
    })
    .where('id', '=', 1)
    .execute();
  return { draftVersion };
};

export const awaitActivation = (
  challenge: string,
  pending: PendingActivation
) => keepFor(activationKey(challenge), pending, ACTIVATION_SECONDS);

export const takePendingActivation = async (
  ticket: Ticket,
  account: AccountContext
) => {
  const pending = await takeOnce<PendingActivation>(
    activationKey(ticket.challenge)
  );
  return pending?.accountId === account.id &&
    pending.deviceId === account.deviceId &&
    ticket.connection.type === 'draft' &&
    ticket.connection.version === pending.draftVersion
    ? pending
    : null;
};

/** Makes the draft active and links the operator who signed in with it. */
export const activateDraft = async (
  tx: Tx,
  input: {
    account: AccountContext;
    pending: PendingActivation;
    ticket: Ticket;
  }
): Promise<'active' | 'stale' | 'linked-elsewhere'> => {
  const { account, pending, ticket } = input;
  const row = await lockRow(tx);
  if (
    row.version !== pending.version ||
    row.draft_version !== pending.draftVersion ||
    !row.draft ||
    !row.draft_secret
  )
    return 'stale';
  const next = row.draft;
  const sameConnection =
    row.active?.issuer === next.issuer &&
    row.active.clientId === next.clientId &&
    sameMark(row.active.twoStepMark, next.twoStepMark);
  const connectionId =
    sameConnection && row.connection_id ? row.connection_id : randomUUID();

  const linkedId = await findLinkedAccountId(tx, ticket.person);
  if (linkedId !== null && linkedId !== account.id) return 'linked-elsewhere';
  if (linkedId) await noteProviderSignIn(tx, ticket.person, connectionId);
  else if (
    !(await linkPerson(tx, {
      accountId: account.id,
      person: ticket.person,
      connectionId,
      actorId: account.id,
    }))
  )
    return 'linked-elsewhere';

  await tx
    .updateTable('sign_in_provider')
    .set({
      version: row.version + 1,
      active: JSON.stringify(next),
      connection_id: connectionId,
      secret: row.draft_secret,
      ...(row.draft_secret !== row.secret && { secret_set_at: new Date() }),
      draft: null,
      draft_secret: null,
    })
    .where('id', '=', 1)
    .execute();
  // This device has just been let in by the provider.
  await tx
    .updateTable('devices')
    .set({
      provider_connection_id: connectionId,
      provider_confirmed_at: new Date(),
    })
    .where('id', '=', account.deviceId)
    .where('account_id', '=', account.id)
    .execute();
  await recordProviderChange(tx, {
    action: row.active ? 'changed' : 'connected',
    actorId: account.id,
    fields: [
      ...changedFields(row.active, next),
      ...(row.draft_secret !== row.secret ? ['clientSecret'] : []),
    ],
  });
  return 'active';
};

/** The settings that say nothing about how to reach the provider. */
export const changePolicy = async (
  tx: Tx,
  input: {
    actorId: string;
    expectedVersion: number;
    policy: Pick<
      SignInProviderSettings,
      'name' | 'required' | 'signInAgainAfterDays'
    >;
  }
): Promise<'saved' | 'stale' | 'not-linked' | 'no-domains'> => {
  const { actorId, expectedVersion, policy } = input;
  const row = await lockRow(tx);
  if (row.version !== expectedVersion || !row.active) return 'stale';
  if (
    policy.required === 'organization' &&
    row.active.emailDomains.length === 0
  )
    return 'no-domains';
  // An operator who has never come in through the provider would be the first
  // to be shut out.
  if (
    policy.required !== 'optional' &&
    !(await tx
      .selectFrom('account_identities')
      .select('account_id')
      .where('account_id', '=', actorId)
      .where('issuer', '=', row.active.issuer)
      .where('last_connection_id', '=', row.connection_id)
      .executeTakeFirst())
  )
    return 'not-linked';
  const next: SignInProviderSettings = { ...row.active, ...policy };
  const fields = changedFields(row.active, next);
  if (fields.length === 0) return 'saved';
  await tx
    .updateTable('sign_in_provider')
    .set({ version: row.version + 1, active: JSON.stringify(next) })
    .where('id', '=', 1)
    .execute();
  await recordProviderChange(tx, { action: 'changed', actorId, fields });
  return 'saved';
};

/** Everybody signs in as before. Links stay, for connecting again. */
export const disconnect = async (
  tx: Tx,
  { actorId, expectedVersion }: { actorId: string; expectedVersion: number }
): Promise<'disconnected' | 'stale'> => {
  const row = await lockRow(tx);
  if (row.version !== expectedVersion || !row.active) return 'stale';
  await tx
    .updateTable('sign_in_provider')
    .set({
      version: row.version + 1,
      active: null,
      connection_id: null,
      secret: null,
      secret_set_at: null,
      draft: null,
      draft_secret: null,
    })
    .where('id', '=', 1)
    .execute();
  await tx.deleteFrom('operator_sign_in_links').execute();
  await tx.deleteFrom('account_link_requests').execute();
  await recordProviderChange(tx, { action: 'disconnected', actorId });
  return 'disconnected';
};

export const readOverview = async (
  accountId: string
): Promise<Omit<SignInProviderOverview, 'verification'>> => {
  const row = await database
    .selectFrom('sign_in_provider')
    .select(['version', 'active', 'secret_set_at'])
    .where('id', '=', 1)
    .executeTakeFirstOrThrow();
  const linked = await database
    .selectFrom('account_identities as identity')
    .innerJoin('accounts', 'accounts.id', 'identity.account_id')
    .select((eb) => [
      eb.fn.countAll<string>().as('people'),
      eb.fn
        .countAll<string>()
        .filterWhere('identity.account_id', '=', accountId)
        .as('self'),
    ])
    .where('identity.issuer', '=', row.active?.issuer ?? '')
    .where('accounts.status', '=', AccountStatus.Active)
    .executeTakeFirstOrThrow();
  const history = await database
    .selectFrom('sign_in_provider_audit as audit')
    .leftJoin('accounts as actor', 'actor.id', 'audit.actor_account_id')
    .leftJoin('accounts as subject', 'subject.id', 'audit.subject_account_id')
    .select([
      'audit.sequence',
      'audit.action',
      'audit.fields',
      'audit.changed_at',
      'actor.name as actorName',
      'subject.name as subjectName',
    ])
    .orderBy('audit.sequence', 'desc')
    .limit(HISTORY)
    .execute();
  return {
    version: row.version,
    active: row.active,
    secretSetAt: row.secret_set_at?.toISOString() ?? null,
    callbackUrl: callbackUrl(),
    startUrl: startUrl(),
    webOrigin: webOrigin(),
    obstacle: findObstacle(),
    linkedPeople: Number(linked.people),
    selfLinked: Number(linked.self) > 0,
    requests: row.active ? await readLinkRequests() : [],
    history: history.map(({ changed_at, ...entry }) => ({
      ...entry,
      changedAt: changed_at.toISOString(),
    })),
  };
};
