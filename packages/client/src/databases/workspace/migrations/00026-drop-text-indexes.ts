import { Migration, sql } from 'kysely';

// Nothing searched these tables, and their rows could not be removed: they are
// contentless, so `id` reads as NULL and `where id = ...` matches no row. The
// words of a deleted page stayed on the device.
export const dropTextIndexes: Migration = {
  up: async (db) => {
    await sql`DROP TABLE IF EXISTS node_texts`.execute(db);
    await sql`DROP TABLE IF EXISTS document_texts`.execute(db);
  },
  down: async (db) => {
    await sql`
      CREATE VIRTUAL TABLE node_texts USING fts5(id UNINDEXED, name, attributes, content='', contentless_delete=1);
    `.execute(db);
    await sql`
      CREATE VIRTUAL TABLE document_texts USING fts5(id UNINDEXED, text, content='', contentless_delete=1);
    `.execute(db);
  },
};
