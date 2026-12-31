import type { Migration } from 'kysely';

export const indexInteractionRecipient: Migration = {
  async up(db) {
    await db.schema
      .createIndex('node_interactions_root_recipient_revision_idx')
      .on('node_interactions')
      .columns(['root_id', 'collaborator_id', 'revision'])
      .execute();
  },
  async down(db) {
    await db.schema
      .dropIndex('node_interactions_root_recipient_revision_idx')
      .execute();
  },
};
