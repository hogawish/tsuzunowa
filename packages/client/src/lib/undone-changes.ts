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

const changedNodeId = sql<string>`coalesce(json_extract(data, '$.nodeId'), json_extract(data, '$.documentId'))`;

/** What the person wrote, rather than a sign that they had read a node. */
const written = ['node.create', 'node.update', 'document.update'] as const;

/** Whether something written in this node still has to be sent. */
export const hasUnsentWriting = async (
  database:
    | Kysely<WorkspaceDatabaseSchema>
    | Transaction<WorkspaceDatabaseSchema>,
  nodeId: string,
  types: readonly (typeof written)[number][] = written
): Promise<boolean> => {
  const row = await database
    .selectFrom('mutations')
    .select('id')
    .where(changedNodeId, '=', nodeId)
    .where('type', 'in', types)
    .limit(1)
    .executeTakeFirst();
  return !!row;
};

const waitingCopies = (database: Kysely<WorkspaceDatabaseSchema>) =>
  database
    .selectFrom('undone_changes')
    .select(['id', sql<string>`json_extract(data, '$.node.id')`.as('nodeId')])
    .where(sql`json_extract(data, '$.isWaiting')`, '=', 1)
    .execute();

/** The server took all that a copy was kept for, so nobody needs it. */
export const dropSentCopies = async (
  database: Kysely<WorkspaceDatabaseSchema>
): Promise<void> => {
  for (const { id, nodeId } of await waitingCopies(database))
    if (!(await hasUnsentWriting(database, nodeId)))
      await database
        .deleteFrom('undone_changes')
        .where('id', '=', id)
        .execute();
};

/**
 * The server refused something that was written in these nodes. What was kept
 * of them is shown, unless they are here again: then it is undone there.
 */
export const showRefusedCopies = async (
  database: Kysely<WorkspaceDatabaseSchema>,
  nodeIds: Set<string>
): Promise<void> => {
  for (const { id, nodeId } of await waitingCopies(database)) {
    if (!nodeIds.has(nodeId)) continue;
    await sql`
      UPDATE undone_changes SET data = json_remove(data, '$.isWaiting')
      WHERE id = ${id}
        AND NOT EXISTS (SELECT 1 FROM nodes WHERE id = ${nodeId})
    `.execute(database);
  }
};

/**
 * Takes what is queued for a node that is no longer here out of the queue. The
 * server can only refuse it. Says whether any of it was something the person
 * wrote, rather than a sign that they had read the node.
 */
export const dropQueuedChanges = async (
  trx: Transaction<WorkspaceDatabaseSchema>,
  nodeId: string,
  exceptWriting = false
): Promise<boolean> => {
  const dropped = await trx
    .deleteFrom('mutations')
    .where(changedNodeId, '=', nodeId)
    .$if(exceptWriting, (query) => query.where('type', 'not in', written))
    .returning('type')
    .execute();
  return dropped.some(
    ({ type }) =>
      // Without the state of the node, it can never be sent.
      type === 'node.edit' || (written as readonly string[]).includes(type)
  );
};
