import { Migration } from 'kysely';

export const alterDevicesVersionColumn: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('devices')
      .alterColumn('version', (col) => col.setDataType('varchar(255)'))
      .execute();
  },
  down: async (db) => {
    // PostgreSQL rejects narrowing while any stored version is too long.
    // Preserve those values and require a compatible backup for that rollback.
    await db.schema
      .alterTable('devices')
      .alterColumn('version', (col) => col.setDataType('varchar(30)'))
      .execute();
  },
};
