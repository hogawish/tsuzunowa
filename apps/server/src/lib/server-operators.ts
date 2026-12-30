import { sql, type Kysely, type Transaction } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';

/**
 * The one rule for who is a server operator: accounts in `server_operators`,
 * and those named in the configuration. The latter work whatever the database
 * says, so they are the way back in when no operator can sign in.
 *
 * This does not look at the account's status. Callers that let someone act
 * check that the account is active.
 */
export const readServerOperatorIds = async (
  db: Kysely<DatabaseSchema> = database
): Promise<string[]> => {
  const stored = await db
    .selectFrom('server_operators')
    .select('account_id')
    .execute();
  return [
    ...new Set([
      ...config.administration.operatorAccountIds,
      ...stored.map((row) => row.account_id),
    ]),
  ];
};

/**
 * Whatever adds, removes or suspends an operator takes this lock first and
 * reads who the operators are after it. Two such changes therefore never both
 * rely on an operator that the other one is taking away.
 */
export const lockServerOperators = (tx: Transaction<DatabaseSchema>) =>
  sql`select pg_advisory_xact_lock(743128, 94)`.execute(tx);

export const isServerOperator = async (
  accountId: string,
  db: Kysely<DatabaseSchema> = database
): Promise<boolean> => {
  if (config.administration.operatorAccountIds.includes(accountId)) return true;
  const stored = await db
    .selectFrom('server_operators')
    .select('account_id')
    .where('account_id', '=', accountId)
    .executeTakeFirst();
  return !!stored;
};
