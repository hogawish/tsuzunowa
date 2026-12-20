import { type Migration, sql } from 'kysely';

// A node is looked up by what it is far more often than by where it sits,
// and the only index this table had leads with the parent. Reading by type
// therefore walked every node, which a workspace holding a large import
// makes expensive.
//
// The database a record belongs to lives in its attributes rather than in a
// column, so the index has to store the same expression the query builder
// writes in packages/client/src/lib/nodes.ts. An index on a differently
// spelled expression is never used, so the two are pinned together by
// packages/client/test/node-list-index.test.ts.
//
// Type alone needs no second index: it leads this one.
export const nodesTypeDatabaseIdIndex = `CREATE INDEX nodes_type_database_id_index
  ON nodes (type, json_extract(attributes, '$.databaseId'))`;

export const indexNodesByType: Migration = {
  up: async (db) => {
    await sql.raw(nodesTypeDatabaseIdIndex).execute(db);
  },
  down: async (db) => {
    await sql`DROP INDEX nodes_type_database_id_index`.execute(db);
  },
};
