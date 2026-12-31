import { sql } from 'kysely';

import {
  IdType,
  nodeCheckListLimit,
  type NodeCheckInput,
  type NodeCheckOutput,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { isInsideArchive } from '@colanode/server/lib/archive-filter';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { canSyncRoot } from '@colanode/server/lib/groups';
import type { WorkspaceContext } from '@colanode/server/types/api';

/**
 * Compares what a device holds of a space with what the stream of its updates
 * has sent by now, and lists the ranges that differ. Null when the caller may
 * not read the space.
 */
export const checkNodes = async (
  workspace: WorkspaceContext,
  { rootId, ranges, until, filesAfter, archives }: NodeCheckInput
): Promise<NodeCheckOutput | null> => {
  if (!(await canSyncRoot(workspace.id, workspace.user.id, rootId)))
    return null;

  const starts = ranges.map(({ from }) => from);
  // The same nodes as in the stream, and the last revision it gives them.
  const listed = sql`
    SELECT n.id COLLATE "C" AS id,
      width_bucket(n.id COLLATE "C", ${starts}::text[] COLLATE "C") - 1 AS index,
      (SELECT max(u.revision) FROM node_updates u WHERE u.node_id = n.id)
        AS revision
    FROM nodes n
    WHERE n.root_id = ${rootId} AND n.workspace_id = ${workspace.id}
      AND n.id COLLATE "C" >= ${starts[0]!}
      ${until === undefined ? sql`` : sql`AND n.id COLLATE "C" < ${until}`}
      ${archives ? sql`AND NOT ${isInsideArchive(sql.ref('n.id'))}` : sql``}
      AND ${chatPolicyAllowsNode(sql.ref('n.id'), sql.ref('n.workspace_id'))}
  `;
  const compared =
    filesAfter === undefined
      ? sql`revision IS NOT NULL`
      : sql`revision IS NOT NULL AND
          (right(id, 2) <> ${IdType.File} OR revision > ${filesAfter})`;

  const { rows } = await sql<{ index: number; hash: string }>`
    SELECT index, encode(sha256(convert_to(
      string_agg(id || ' ' || revision, ',' ORDER BY id), 'UTF8')), 'hex')
      AS hash
    FROM (${listed}) listed
    WHERE ${compared}
    GROUP BY index
  `.execute(database);
  const hashes = new Map(rows.map((row) => [row.index, row.hash]));
  // A range without a node here has no row, and differs from any other.
  const different = ranges.flatMap(({ hash }, index) =>
    hashes.get(index) === hash ? [] : [index]
  );
  const next = different[nodeCheckListLimit] ?? null;
  if (different.length === 0) return { nodes: [], next };

  const nodes = await sql<{ id: string; revision: string }>`
    SELECT id, revision::text FROM (${listed}) listed
    WHERE index = ANY(${different.slice(0, nodeCheckListLimit)}::int[])
      AND ${compared}
    ORDER BY id
  `.execute(database);
  return { nodes: nodes.rows.map(({ id, revision }) => [id, revision]), next };
};
