import { Migration } from 'kysely';

/**
 * Everything that asks "what is inside this page" reads nodes by parent: the
 * page export, shared pages, space invitations, the Notion enrichment and
 * repair paths. The table had no index but its primary key, so each of those
 * read every row. That is invisible on a small workspace and is not on a
 * large one.
 *
 * The id column is part of the index because the children are read in id
 * order, two hundred at a time; without it the whole set of children has to
 * be gathered and sorted before the first page can be returned.
 */
export const createNodesParentIndex: Migration = {
  up: async (db) => {
    await db.schema
      .createIndex('nodes_workspace_parent_idx')
      .on('nodes')
      .columns(['workspace_id', 'parent_id', 'id'])
      .execute();
  },
  down: async (db) => {
    await db.schema.dropIndex('nodes_workspace_parent_idx').execute();
  },
};
