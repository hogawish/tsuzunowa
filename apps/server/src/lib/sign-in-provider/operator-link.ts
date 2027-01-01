import { sql } from 'kysely';

import { AccountStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { isServerOperator } from '@colanode/server/lib/server-operators';
import { recordProviderChange } from '@colanode/server/lib/sign-in-provider/linking';
import {
  createSecret,
  hashSecret,
} from '@colanode/server/lib/sign-in-provider/secret';
import { holdActiveProvider } from '@colanode/server/lib/sign-in-provider/settings';

export const LINK_MINUTES = 15;
const SESSION_MS = 60 * 60 * 1000;

export type OperatorLink =
  | { token: string }
  | 'not-connected'
  | 'not-found'
  | 'not-operator';

/** Replaces an earlier link of the same person. Only its hash is stored. */
export const createOperatorLink = (email: string): Promise<OperatorLink> =>
  database.transaction().execute(async (tx) => {
    if (!(await holdActiveProvider(tx))) return 'not-connected';
    const accounts = await tx
      .selectFrom('accounts')
      .select('id')
      .where(sql<string>`lower(email)`, '=', email.trim().toLowerCase())
      .where('status', '=', AccountStatus.Active)
      .execute();
    const account = accounts[0];
    if (!account || accounts.length > 1) return 'not-found';
    if (!(await isServerOperator(account.id, tx))) return 'not-operator';
    const token = createSecret();
    const link = {
      token_hash: hashSecret(token),
      created_at: new Date(),
      expires_at: new Date(Date.now() + LINK_MINUTES * 60_000),
    };
    await tx
      .insertInto('operator_sign_in_links')
      .values({ account_id: account.id, ...link })
      .onConflict((oc) => oc.column('account_id').doUpdateSet(link))
      .execute();
    await recordProviderChange(tx, {
      action: 'link-created',
      actorId: null,
      subjectId: account.id,
    });
    return { token };
  });

/** One use. Whoever is no longer an operator cannot use an earlier link. */
export const useOperatorLink = (token: string) =>
  database.transaction().execute(async (tx) => {
    if (!(await holdActiveProvider(tx))) return null;
    const link = await tx
      .deleteFrom('operator_sign_in_links')
      .where('token_hash', '=', hashSecret(token))
      .returning(['account_id', 'expires_at'])
      .executeTakeFirst();
    if (!link || link.expires_at <= new Date()) return null;
    const account = await tx
      .selectFrom('accounts')
      .selectAll()
      .where('id', '=', link.account_id)
      .where('status', '=', AccountStatus.Active)
      .forShare()
      .executeTakeFirst();
    if (!account || !(await isServerOperator(account.id, tx))) return null;
    await recordProviderChange(tx, {
      action: 'link-used',
      actorId: account.id,
      subjectId: account.id,
    });
    return { account, expiresAt: new Date(Date.now() + SESSION_MS) };
  });
