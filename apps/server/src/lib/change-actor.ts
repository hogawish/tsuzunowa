import { AsyncLocalStorage } from 'node:async_hooks';

import { sql, type Kysely } from 'kysely';
import pg from 'pg';

import type { DatabaseSchema } from '@colanode/server/data/schema';

/**
 * Who is making the changes of the current request or job. The database reads
 * this when it records a change to someone's access (see migration 00063).
 */
export type ChangeActor =
  | { type: 'account'; accountId: string }
  | { type: 'agent_key' | 'management_key'; accountId: string; keyId: string }
  // Work of the server itself. `userId` is the member who set it off, if any.
  | { type: 'server'; source: string; userId?: string };

const SETTING = 'tsuzunowa.actor';

const currentActor = new AsyncLocalStorage<ChangeActor>();

export const runAsActor = <T>(actor: ChangeActor, work: () => T): T =>
  currentActor.run(actor, work);

/**
 * Opens a transaction and names its actor in one round trip, so that recording
 * who made a change does not slow down an import of many nodes. The setting
 * ends with the transaction and cannot reach the next user of the connection.
 */
export const beginStatement = (): string => {
  const actor = currentActor.getStore();
  if (!actor) return 'begin';
  const value = pg.escapeLiteral(JSON.stringify(actor));
  return `begin; select set_config('${SETTING}', ${value}, true)`;
};

/** For callers that learn who is acting only inside the transaction. */
export const setTransactionActor = async (
  trx: Kysely<DatabaseSchema>,
  actor: ChangeActor
) => {
  await sql`select set_config(${SETTING}, ${JSON.stringify(actor)}, true)`.execute(
    trx
  );
};

/**
 * Why the rest of this transaction makes someone administrator of a space.
 * The database keeps it with the entry (see migration 00070).
 */
export const setTransactionReason = async (
  trx: Kysely<DatabaseSchema>,
  reason: string
) => {
  await sql`select set_config('tsuzunowa.reason', ${reason}, true)`.execute(
    trx
  );
};
