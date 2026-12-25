import { type Kysely, sql, type Transaction } from 'kysely';

import { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace';
import {
  DeleteNodeMutationData,
  DocumentContent,
  extractDocumentText,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

/** The nodes whose deletion still waits to be sent. */
export const queuedDeletions = async (
  database: Kysely<WorkspaceDatabaseSchema>
): Promise<Set<string>> => {
  const mutations = await database
    .selectFrom('mutations')
    .select('data')
    .where('type', '=', 'node.delete')
    .execute();
  return new Set(
    mutations.map(
      ({ data }) => (JSON.parse(data) as DeleteNodeMutationData).nodeId
    )
  );
};

/**
 * Clears what a node that was deleted here left behind, before the server's
 * copy of it is put back. Its last edits were dropped with the deletion and
 * nobody else has them, so the body goes back to what the server confirmed.
 */
export const clearDeletedNode = async (
  trx: Transaction<WorkspaceDatabaseSchema>,
  nodeId: string
): Promise<void> => {
  await trx.deleteFrom('tombstones').where('id', '=', nodeId).execute();
  // Foreign keys remove these only where the database enforces them.
  await trx.deleteFrom('node_states').where('id', '=', nodeId).execute();
  await trx.deleteFrom('node_updates').where('node_id', '=', nodeId).execute();
  await trx
    .deleteFrom('node_references')
    .where('node_id', '=', nodeId)
    .execute();

  const unsent = await trx
    .deleteFrom('document_updates')
    .where('document_id', '=', nodeId)
    .returning('id')
    .execute();
  if (unsent.length === 0) return;

  const confirmed = await trx
    .selectFrom('document_states')
    .select('state')
    .where('id', '=', nodeId)
    .executeTakeFirst();
  if (!confirmed) {
    await trx.deleteFrom('documents').where('id', '=', nodeId).execute();
    await trx.deleteFrom('document_texts').where('id', '=', nodeId).execute();
    return;
  }
  const content = new YDoc(confirmed.state).getObject<DocumentContent>();
  await trx
    .updateTable('documents')
    .set({
      content: JSON.stringify(content),
      local_revision: sql<string>`local_revision + 1`,
    })
    .where('id', '=', nodeId)
    .execute();
  await trx.deleteFrom('document_texts').where('id', '=', nodeId).execute();
  await trx
    .insertInto('document_texts')
    .values({ id: nodeId, text: extractDocumentText(nodeId, content) })
    .execute();
};
