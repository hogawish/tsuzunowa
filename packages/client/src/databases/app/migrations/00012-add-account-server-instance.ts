import { Migration } from 'kysely';

// Empty until the server next lets the account in.
export const addAccountServerInstance: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('accounts')
      .addColumn('server_instance', 'text')
      .execute();
  },
  down: async (db) => {
    await db.schema
      .alterTable('accounts')
      .dropColumn('server_instance')
      .execute();
  },
};
