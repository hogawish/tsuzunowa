import type { Transaction } from 'kysely';

import { AccountStatus, hasNodeRole, type NodeRole } from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';

type Tx = Transaction<DatabaseSchema>;

/**
 * Whether any of these members is suspended. Call it before giving them
 * access: what is given now would count as soon as the account is resumed.
 * The lock makes the change and a suspension wait for each other.
 */
export const includesSuspendedMember = async (
  tx: Tx,
  userIds: string[]
): Promise<boolean> => {
  if (userIds.length === 0) return false;
  const accounts = await tx
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select('accounts.status')
    .where('users.id', 'in', userIds)
    .orderBy('accounts.id')
    .forShare('accounts')
    .execute();
  return accounts.some(({ status }) => status === AccountStatus.Suspended);
};

/** The people who get more from the new roles than they had before. */
export const findRaisedCollaborators = (
  before: Record<string, NodeRole>,
  after: Record<string, NodeRole>
): string[] =>
  Object.entries(after)
    .filter(([id, role]) => !before[id] || !hasNodeRole(before[id], role))
    .map(([id]) => id);
