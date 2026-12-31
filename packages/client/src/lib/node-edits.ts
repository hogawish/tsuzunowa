import { type Kysely, sql, type Transaction } from 'kysely';

import { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace';
import { generateId, IdType, NodeAttributes } from '@colanode/core';

type Database =
  | Kysely<WorkspaceDatabaseSchema>
  | Transaction<WorkspaceDatabaseSchema>;

/**
 * A change to a node whose state is not on this device, queued as the values
 * before and after it. It is only ever kept here: once there is a state, it
 * becomes a `node.update` in the same place of the queue, and that is sent.
 */
export type NodeEditData = {
  nodeId: string;
  before: NodeAttributes;
  after: NodeAttributes;
  createdAt: string;
};

export type NodeEdit = { id: string; data: NodeEditData };

const nodeIdOf = sql<string>`json_extract(data, '$.nodeId')`;

export const findNodeEdit = async (
  database: Database,
  nodeId: string
): Promise<NodeEdit | null> => {
  const row = await database
    .selectFrom('mutations')
    .select(['id', 'data'])
    .where('type', '=', 'node.edit')
    .where(nodeIdOf, '=', nodeId)
    .executeTakeFirst();
  return row
    ? { id: row.id, data: JSON.parse(row.data) as NodeEditData }
    : null;
};

/** What is queued for the given nodes, or for any, from the oldest on. */
export const listNodeEdits = (
  database: Database,
  nodeIds?: string[]
): Promise<{ id: string; nodeId: string }[]> =>
  database
    .selectFrom('mutations')
    .select(['id', nodeIdOf.as('nodeId')])
    .where('type', '=', 'node.edit')
    .$if(!!nodeIds, (query) => query.where(nodeIdOf, 'in', nodeIds!))
    .orderBy('id', 'asc')
    .execute();

/**
 * Queues an edit. One that already waits for the same node takes it in, and
 * goes away when it leads back to where it began.
 */
export const queueNodeEdit = async (
  trx: Transaction<WorkspaceDatabaseSchema>,
  edit: NodeEditData,
  isSame: (before: NodeAttributes, after: NodeAttributes) => boolean
): Promise<void> => {
  const waiting = await findNodeEdit(trx, edit.nodeId);
  if (!waiting) {
    await trx
      .insertInto('mutations')
      .values({
        id: generateId(IdType.Mutation),
        type: 'node.edit',
        data: JSON.stringify(edit),
        created_at: edit.createdAt,
        retries: 0,
      })
      .execute();
    return;
  }
  const { before } = waiting.data;
  if (isSame(before, edit.after)) {
    await trx.deleteFrom('mutations').where('id', '=', waiting.id).execute();
    return;
  }
  await trx
    .updateTable('mutations')
    .set({ data: JSON.stringify({ ...edit, before }) })
    .where('id', '=', waiting.id)
    .execute();
};
