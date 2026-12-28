import { sql, type Transaction } from 'kysely';

import type {
  IpRange,
  IpRestrictionAction,
  IpRestrictionState,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { runAsActor } from '@colanode/server/lib/change-actor';
import { config } from '@colanode/server/lib/config';
import { isWidened } from '@colanode/server/lib/ip-restriction/addresses';

type Tx = Transaction<DatabaseSchema>;

export const CONFIRM_MINUTES = 10;

export const isSuspendedByConfiguration = () =>
  config.administration.ipRestriction === 'off';

// The database's clock decides when the time is up, so every server agrees.
const settingsQuery = (tx?: Tx) =>
  (tx ?? database)
    .selectFrom('ip_restriction_settings')
    .selectAll()
    .select(
      sql<
        number | null
      >`(extract(epoch from confirm_by - clock_timestamp()) * 1000)::float8`.as(
        'confirm_in_ms'
      )
    )
    .where('id', '=', 1);

export const readIpRestriction = () =>
  settingsQuery().executeTakeFirstOrThrow();

export type StoredIpRestriction = Awaited<ReturnType<typeof readIpRestriction>>;

const lockIpRestriction = (tx: Tx) =>
  settingsQuery(tx).forUpdate().executeTakeFirstOrThrow();

export const isExpired = (stored: StoredIpRestriction) =>
  stored.confirm_in_ms !== null && stored.confirm_in_ms <= 0;

/** What applies now, whether or not an expired change was put back yet. */
export const effectiveState = (
  stored: StoredIpRestriction
): IpRestrictionState =>
  isExpired(stored) && stored.previous
    ? stored.previous
    : { enabled: stored.enabled, ranges: stored.ranges };

const save = async (
  tx: Tx,
  stored: StoredIpRestriction,
  input: {
    action: IpRestrictionAction;
    actorId: string | null;
    next?: IpRestrictionState;
    provisional?: boolean;
    suspended?: boolean;
  }
) => {
  const current = { enabled: stored.enabled, ranges: stored.ranges };
  const next = input.next ?? current;
  const row = await tx
    .updateTable('ip_restriction_settings')
    .set({
      version: stored.version + 1,
      enabled: next.enabled,
      ranges: JSON.stringify(next.ranges),
      previous: input.provisional ? JSON.stringify(current) : null,
      confirm_by: input.provisional
        ? sql<Date>`clock_timestamp() + ${CONFIRM_MINUTES} * interval '1 minute'`
        : null,
      suspended: input.suspended ?? stored.suspended,
    })
    .where('id', '=', 1)
    .returning(['version', 'confirm_by'])
    .executeTakeFirstOrThrow();
  await tx
    .insertInto('ip_restriction_settings_audit')
    .values({
      action: input.action,
      actor_account_id: input.actorId,
      previous: JSON.stringify(current),
      next: JSON.stringify(next),
    })
    .execute();
  return {
    version: row.version,
    confirmBy: row.confirm_by?.toISOString() ?? null,
  };
};

const asServer = <T>(work: (tx: Tx) => Promise<T>) =>
  runAsActor({ type: 'server', source: 'ip-restriction' }, () =>
    database.transaction().execute(work)
  );

/** Puts the previous setting back when nobody confirmed the new one in time. */
export const putBackIfExpired = () =>
  asServer(async (tx) => {
    const stored = await lockIpRestriction(tx);
    if (!isExpired(stored) || !stored.previous) return false;
    await save(tx, stored, {
      action: 'expired',
      actorId: null,
      next: stored.previous,
    });
    return true;
  });

/** Keeps a record of when the configuration file turned the restriction off. */
export const recordSuspension = () =>
  asServer(async (tx) => {
    const stored = await lockIpRestriction(tx);
    const suspended = isSuspendedByConfiguration();
    if (stored.suspended === suspended) return;
    // An unconfirmed change keeps its deadline.
    await tx
      .updateTable('ip_restriction_settings')
      .set({ suspended, version: stored.version + 1 })
      .where('id', '=', 1)
      .execute();
    const state = JSON.stringify({
      enabled: stored.enabled,
      ranges: stored.ranges,
    });
    await tx
      .insertInto('ip_restriction_settings_audit')
      .values({
        action: suspended ? 'suspended' : 'resumed',
        actor_account_id: null,
        previous: state,
        next: state,
      })
      .execute();
  });

const isSame = (a: IpRestrictionState, b: IpRestrictionState) =>
  a.enabled === b.enabled &&
  a.ranges.length === b.ranges.length &&
  a.ranges.every(
    (range, index) =>
      range.cidr === b.ranges[index]!.cidr &&
      range.name === b.ranges[index]!.name
  );

/** Whether somebody who gets in now could be shut out by the change. */
const needsConfirmation = (
  current: { enabled: boolean; ranges: IpRange[] },
  next: IpRestrictionState
) =>
  next.enabled && (!current.enabled || !isWidened(current.ranges, next.ranges));

export const changeIpRestriction = async (
  tx: Tx,
  input: {
    actorId: string;
    next: IpRestrictionState;
    expectedVersion: number;
  }
) => {
  const stored = await lockIpRestriction(tx);
  if (stored.confirm_by) return 'waiting' as const;
  if (stored.version !== input.expectedVersion) return 'stale' as const;
  if (isSame(stored, input.next))
    return { version: stored.version, confirmBy: null };
  return save(tx, stored, {
    action: 'changed',
    actorId: input.actorId,
    next: input.next,
    provisional: needsConfirmation(stored, input.next),
  });
};

/** Keeps the change for good, or puts the previous setting back at once. */
export const finishIpRestriction = async (
  tx: Tx,
  input: { actorId: string; expectedVersion: number; keep: boolean }
) => {
  const stored = await lockIpRestriction(tx);
  if (
    !stored.confirm_by ||
    !stored.previous ||
    isExpired(stored) ||
    stored.version !== input.expectedVersion
  )
    return 'stale' as const;
  return save(tx, stored, {
    action: input.keep ? 'confirmed' : 'undone',
    actorId: input.actorId,
    next: input.keep ? undefined : stored.previous,
  });
};
