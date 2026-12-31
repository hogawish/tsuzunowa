import { Kysely, sql, Transaction } from 'kysely';

import { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace';
import { UndoneChange } from '@colanode/client/types/undone-changes';
import { DocumentContent, generateId, IdType } from '@colanode/core';

/**
 * Keeps a change that is being taken back. It belongs in the transaction that
 * takes it back, so that the content is always in one place or the other.
 */
export const keepUndoneChange = async (
  database:
    | Kysely<WorkspaceDatabaseSchema>
    | Transaction<WorkspaceDatabaseSchema>,
  change: UndoneChange
): Promise<void> => {
  await database
    .insertInto('undone_changes')
    .values({
      id: generateId(IdType.Mutation),
      data: JSON.stringify(change),
      created_at: new Date().toISOString(),
    })
    .execute();
};

export const readDocumentContent = async (
  database:
    | Kysely<WorkspaceDatabaseSchema>
    | Transaction<WorkspaceDatabaseSchema>,
  id: string
): Promise<DocumentContent | null> => {
  const document = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', id)
    .executeTakeFirst();
  return document ? (JSON.parse(document.content) as DocumentContent) : null;
};

/**
 * Takes what is queued for a node that is no longer here out of the queue. The
 * server can only refuse it. Says whether any of it was something the person
 * wrote, rather than a sign that they had read the node.
 */
export const dropQueuedChanges = async (
  trx: Transaction<WorkspaceDatabaseSchema>,
  nodeId: string
): Promise<boolean> => {
  const dropped = await trx
    .deleteFrom('mutations')
    .where(
      sql<string>`coalesce(json_extract(data, '$.nodeId'), json_extract(data, '$.documentId'))`,
      '=',
      nodeId
    )
    .returning('type')
    .execute();
  return dropped.some(
    ({ type }) =>
      type === 'node.create' ||
      type === 'node.update' ||
      type === 'node.edit' ||
      type === 'document.update'
  );
};
