import type { Kysely } from 'kysely';
import { AccountStatus, generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type {
  DatabaseSchema,
  SelectAccount,
} from '@colanode/server/data/schema';
import { getNameFromEmail } from '@colanode/server/lib/utils';
export const getOrCreateInvitationAccount = async (
  email: string,
  connection: Kysely<DatabaseSchema> = database
): Promise<SelectAccount | undefined> => {
  const account = await connection
    .selectFrom('accounts')
    .selectAll()
    .where('email', '=', email)
    .executeTakeFirst();

  if (account) {
    return account;
  }

  const createdAccount = await connection
    .insertInto('accounts')
    .returningAll()
    .values({
      id: generateId(IdType.Account),
      name: getNameFromEmail(email),
      email: email,
      avatar: null,
      attributes: null,
      password: null,
      status: AccountStatus.Pending,
      created_at: new Date(),
      updated_at: null,
    })
    .onConflict((oc) => oc.column('email').doNothing())
    .executeTakeFirst();

  return (
    createdAccount ??
    connection
      .selectFrom('accounts')
      .selectAll()
      .where('email', '=', email)
      .executeTakeFirst()
  );
};
