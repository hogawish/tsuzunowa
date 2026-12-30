import {
  type CalculatedValue,
  type DatabaseNode,
  type FieldAttributes,
  type FieldValue,
  getFormulaLabels,
  getShownType,
  isErrorValue,
  type Node,
  type RecordNode,
  type RollupAggregation,
  type RollupCell,
  showFormula,
  type SortableRecord,
  sortRollups,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { readResults } from '@colanode/server/lib/record-results';

/** A row with the rollups and formulas that this person may be told. */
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

/** A result as the value of a field of the type it shows, if it is one. */
const toFieldValue = (
  field: FieldAttributes,
  value: CalculatedValue
): FieldValue | null => {
  if (value === null || isErrorValue(value)) return null;
  if (typeof value === 'number') return { type: 'number', value };
  if (typeof value === 'boolean') return { type: 'boolean', value };
  return { type: getShownType(field) === 'date' ? 'string' : 'text', value };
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
        // Views filter and sort by a result as by any other value.
        record.fields = { ...record.fields };
        for (const [id, cell] of Object.entries(cells)) {
          const value = toFieldValue(node.fields[id]!, cell.value);
          if (value) record.fields[id] = value;
        }
      }
    },

    /** Says of each field with results how it is calculated. */
    async describe(node: DatabaseNode): Promise<Map<string, string>> {
      const related = new Map<string, DatabaseNode>();
      for (const field of Object.values(node.fields)) {
        if (field.type !== 'relation' || !field.databaseId) continue;
        const target = trees.get(field.databaseId)?.at(-1);
        if (target?.type === 'database') related.set(target.id, target);
      }
      const { sources } = sortRollups(node, (id) => related.get(id));
      const labels = getFormulaLabels(
        Object.values(node.fields),
        node.nameField?.name || 'Name'
      );
      return new Map(
        [...sources].map(([id, { rollup, formula, rollups }]) => {
          for (const { databaseId } of rollups)
            this.used.set(databaseId, trees.get(databaseId)!);
          if (formula)
            return [id, `= ${showFormula(formula.expression, labels)}`];
          const { fields } = related.get(rollup.databaseId)!;
          const target = rollup.targetFieldId && fields[rollup.targetFieldId];
          return [
            id,
            `${aggregationNames[rollup.aggregation]}${
              target ? ` of ${target.name}` : ''
            } in ${node.fields[rollup.relationFieldId]!.name}`,
          ];
        })
      );
    },
  };
};
