import { sql, type Transaction } from 'kysely';
import { isEqual } from 'lodash-es';

import {
  clearCell,
  type DatabaseNode,
  type FieldValue,
  getNodeModel,
  type RecordAttributes,
  type RecordNode,
  recordAttributesSchema,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import { treeRole } from '@colanode/server/lib/agent-keys';
import { isArchived } from '@colanode/server/lib/archive-filter';
import { mapNode, persistNodeUpdate } from '@colanode/server/lib/nodes';
import {
  answerRollups,
  readResults,
} from '@colanode/server/lib/record-results';
import type { WorkspaceContext } from '@colanode/server/types/api';

type Tx = Transaction<DatabaseSchema>;

const PAGE_BYTES = 1024 * 1024;

/** The rows of the database that an authorized tree ends with. */
const recordsOf = (
  tx: Tx,
  workspace: WorkspaceContext,
  tree: readonly SelectNode[]
) =>
  tx
    .selectFrom('nodes')
    .where('workspace_id', '=', workspace.id)
    .where('parent_id', '=', tree.at(-1)!.id)
    .where('root_id', '=', tree[0]!.id)
    .where('type', '=', 'record')
    .where(sql<boolean>`attributes->>'databaseId' = parent_id`);

export type AgentRecordChange = {
  id: string;
  expectedRevision: string;
  name?: string;
  /** By column ID. A null empties the cell. */
  values: Record<string, FieldValue | null>;
};

export type AgentRecordOutcome = {
  id: string;
  status:
    | 'updated'
    | 'unchanged'
    | 'conflict'
    | 'archived'
    | 'locked'
    | 'unavailable';
  /** Only for a row that is still as it was read, or was just written. */
  revision?: string;
};

/**
 * Changes rows of one database, for one row and for many. A row that cannot be
 * written is left as it is and named in the answer; it does not stop the
 * others, as each is only written over the revision that was read.
 *
 * `tree` ends with the database and has been authorized for writing.
 */
export const changeAgentRecords = async (
  tx: Tx,
  workspace: WorkspaceContext,
  tree: readonly SelectNode[],
  changes: readonly AgentRecordChange[]
) => {
  const { fields: columns } = mapNode(tree.at(-1)!) as DatabaseNode;
  const user = { ...workspace.user, workspaceId: workspace.id };
  const ids = changes.map(({ id }) => id);
  // In one order, so that two requests never wait for each other.
  const locked = await recordsOf(tx, workspace, tree)
    .selectAll()
    .where('id', 'in', ids)
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  const rows = new Map(locked.map((row) => [row.id, row]));
  const archived = new Set(
    (
      await recordsOf(tx, workspace, tree)
        .select('id')
        .where('id', 'in', ids)
        .where(isArchived(sql.ref('nodes.id')))
        .execute()
    ).map(({ id }) => id)
  );
  const stored = new Map<string, Uint8Array[]>();
  for (const { node_id, data } of await tx
    .selectFrom('node_updates')
    .select(['node_id', 'data'])
    .where(
      'node_id',
      'in',
      changes.map(({ id, expectedRevision }) =>
        rows.get(id)?.revision === expectedRevision ? id : ''
      )
    )
    .orderBy('id', 'desc')
    .execute())
    stored.set(node_id, [...(stored.get(node_id) ?? []), data]);

  const nodes = tree.map(mapNode);
  const updates: Awaited<ReturnType<typeof persistNodeUpdate>>[] = [];
  const outcomes: AgentRecordOutcome[] = [];
  for (const { id, expectedRevision, name, values } of changes) {
    const row = rows.get(id);
    const record = row && (mapNode(row) as RecordNode);
    if (
      !row ||
      !record ||
      !getNodeModel('record').canUpdateAttributes({
        user,
        tree: [...nodes, record],
        node: record,
        attributes: record,
      })
    ) {
      outcomes.push({ id, status: 'unavailable' });
      continue;
    }
    if (record.locked) {
      outcomes.push({ id, status: 'locked' });
      continue;
    }
    if (archived.has(id)) {
      outcomes.push({ id, status: 'archived' });
      continue;
    }
    if (row.revision !== expectedRevision) {
      // A request that is sent again finds what it wrote. Without a revision:
      // somebody may have changed other cells, which the agent has not seen.
      const done =
        (name === undefined || name === record.name) &&
        Object.entries(values).every(([field, value]) =>
          isEqual(record.fields[field] ?? null, value)
        );
      outcomes.push({ id, status: done ? 'unchanged' : 'conflict' });
      continue;
    }

    const ydoc = new YDoc(stored.get(id) ?? []);
    const current = ydoc.getObject<RecordAttributes>();
    const fields = { ...record.fields };
    for (const [field, value] of Object.entries(values)) {
      if (value) fields[field] = value;
      else clearCell(fields, field, columns[field]);
    }
    const update = ydoc.update(recordAttributesSchema, {
      ...current,
      name: name ?? current.name,
      fields,
    });
    if (!update) {
      outcomes.push({ id, status: 'unchanged', revision: row.revision });
      continue;
    }
    const updated = await persistNodeUpdate(
      tx,
      row,
      workspace.user.id,
      ydoc.getObject<RecordAttributes>(),
      update
    );
    updates.push(updated);
    outcomes.push({
      id,
      status: 'updated',
      revision: updated.updatedNode.revision,
    });
  }
  return { outcomes, updates };
};

/**
 * Reads rows of one database in the order of their IDs, as the route for one
 * row answers them. `tree` ends with the database and has been authorized.
 */
export const readAgentRecords = async (
  tx: Tx,
  workspace: WorkspaceContext,
  tree: readonly SelectNode[],
  page: { after?: string; limit: number; includeArchived: boolean },
  canRead: (databaseId: string) => Promise<boolean>
) => {
  // Measured before anything is loaded, as one cell can hold a long text.
  const found = await tx
    .selectFrom(
      recordsOf(tx, workspace, tree)
        .select(['id', 'attributes'])
        .$if(!page.includeArchived, (query) =>
          query.where((eb) => eb.not(isArchived(sql.ref('nodes.id'))))
        )
        .where('id', '>', page.after ?? '')
        .orderBy('id')
        .limit(page.limit + 1)
        .as('row')
    )
    .select([
      'id',
      sql<string>`sum(octet_length(attributes::text)) over (order by id)`.as(
        'total'
      ),
    ])
    .orderBy('id')
    .execute();
  const chosen = found
    .slice(0, page.limit)
    .filter(({ total }, position) => position === 0 || +total <= PAGE_BYTES);
  if (chosen.length === 0) return { items: [], nextCursor: null };

  const rows = (
    await recordsOf(tx, workspace, tree)
      .selectAll()
      .select(isArchived(sql.ref('nodes.id')).as('archived'))
      .where(
        'id',
        'in',
        chosen.map(({ id }) => id)
      )
      .orderBy('id')
      .execute()
  ).filter((row) => treeRole([...tree, row], workspace) !== null);
  const records = rows.map((row) => mapNode(row) as RecordNode);
  const read = await readResults(
    tx,
    mapNode(tree.at(-1)!) as DatabaseNode,
    records,
    canRead
  );
  let last = chosen.at(-1)!.id;
  let bytes = 0;
  const items = [];
  for (const [position, row] of rows.entries()) {
    const record = records[position]!;
    const item = {
      id: row.id,
      name: record.name,
      ...(record.locked ? { locked: true } : {}),
      revision: row.revision,
      ...(row.archived ? { archived: true } : {}),
      fields: record.fields,
      rollups: answerRollups(read, row.id),
    };
    // A rollup can list the values of many other rows.
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (items.length > 0 && bytes > PAGE_BYTES) {
      last = items.at(-1)!.id;
      break;
    }
    items.push(item);
  }
  return { items, nextCursor: last === found.at(-1)!.id ? null : last };
};
