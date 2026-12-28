import {
  type DatabaseNode,
  type Node,
  type RecordNode,
  type RollupAggregation,
  type RollupCell,
  type SortableRecord,
  sortRollups,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { readResults } from '@colanode/server/lib/record-results';

/** A row with the rollups that this person may be told. */
export type SiteRecord = SortableRecord & {
  /** By field. Null for one whose rows this person may not read. */
  rollups?: Record<string, RollupCell | null>;
};

const aggregationNames: Record<RollupAggregation, string> = {
  count: 'Number of rows',
  sum: 'Sum',
  average: 'Average',
  min: 'Minimum',
  max: 'Maximum',
};

/**
 * Reads the saved results for one export. Whether a related database may be
 * read is asked once, so that all rows of the export have the same answer.
 */
export const createRollupReader = (
  readTree: (id: string) => Promise<Node[] | null>
) => {
  const trees = new Map<string, Node[] | null>();
  const treeOf = async (id: string) => {
    if (!trees.has(id)) trees.set(id, await readTree(id));
    return trees.get(id)!;
  };

  return {
    /** What is above each database whose rows are in a result. */
    used: new Map<string, Node[]>(),

    async addTo(
      node: DatabaseNode,
      rows: { node: RecordNode; record: SiteRecord }[]
    ) {
      const { results } = await readResults(
        database,
        node,
        rows.map((row) => row.node),
        async (id) => (await treeOf(id)) !== null
      );
      for (const { record } of rows) {
        const cells = results.values[record.id] ?? {};
        record.rollups = {
          ...Object.fromEntries(results.unavailable.map((id) => [id, null])),
          ...cells,
        };
        // Views filter and sort by a result as by any other number.
        record.fields = { ...record.fields };
        for (const [id, { value }] of Object.entries(cells))
          if (value !== null) record.fields[id] = { type: 'number', value };
      }
    },

    /** Says of each rollup with results how it is calculated. */
    async describe(node: DatabaseNode): Promise<Map<string, string>> {
      const related = new Map<string, DatabaseNode>();
      for (const field of Object.values(node.fields)) {
        if (field.type !== 'relation' || !field.databaseId) continue;
        const target = trees.get(field.databaseId)?.at(-1);
        if (target?.type === 'database') related.set(target.id, target);
      }
      const { sources } = sortRollups(node, (id) => related.get(id));
      return new Map(
        [...sources].map(([id, source]) => {
          this.used.set(source.databaseId, trees.get(source.databaseId)!);
          const fields = related.get(source.databaseId)!.fields;
          const target = source.targetFieldId && fields[source.targetFieldId];
          return [
            id,
            `${aggregationNames[source.aggregation]}${
              target ? ` of ${target.name}` : ''
            } in ${node.fields[source.relationFieldId]!.name}`,
          ];
        })
      );
    },
  };
};
