import type { ConvertibleField } from '@colanode/core/lib/field-conversion';
import { replaceFieldReferences } from '@colanode/core/lib/field-conversion-views';
import { findFormulaReads, isFormula } from '@colanode/core/lib/formula-fields';
import {
  calculateFormula,
  isErrorValue,
  sortRollups,
  type StoredResults,
} from '@colanode/core/lib/rollups';
import type { FieldAttributes } from '@colanode/core/registry/nodes/field';
import type { FieldValue } from '@colanode/core/registry/nodes/field-value';
import type { FieldChangePreview } from '@colanode/core/types/field-change';

type Fields = Readonly<Record<string, FieldAttributes>>;
type Row = { name: string; fields: Readonly<Record<string, FieldValue>> };

/** The columns once `from` has become `to`. */
export const changeField = (
  fields: Fields,
  from: ConvertibleField,
  to: ConvertibleField
): Record<string, FieldAttributes> => {
  const next = replaceFieldReferences(fields, from.id, to.id);
  delete next[from.id];
  return { ...next, [to.id]: to };
};

/**
 * Finds out what the formulas of a database show after a change of a column
 * they use, by working out every row with the column as it is and as it will
 * be. Formulas that show nothing to this reader are left out.
 */
export const compareFormulas = (
  database: { rootId: string; fields: Fields },
  from: ConvertibleField,
  to: ConvertibleField,
  getDatabase: Parameters<typeof sortRollups>[1]
) => {
  const next = {
    ...database,
    fields: changeField(database.fields, from, to),
  };
  const reads = findFormulaReads(database.fields);
  const before = sortRollups(database, getDatabase).sources;
  const after = sortRollups(next, (id) => {
    const found = getDatabase(id);
    // A relation can lead to rows of the same database.
    return found?.fields && Object.hasOwn(found.fields, from.id)
      ? { ...found, fields: next.fields }
      : found;
  }).sources;
  const found = Object.values(database.fields)
    .filter(isFormula)
    .filter(
      ({ id }) =>
        before.has(id) &&
        (reads.get(id)!.all.has(from.id) ||
          before
            .get(id)!
            .rollups.some(({ targetFieldId }) => targetFieldId === from.id))
    )
    .map(({ id, name }) => ({
      id,
      result: { name, errors: 0, changed: 0, stops: !after.has(id) },
    }));

  const calculate = (
    sources: typeof before,
    fields: Fields,
    row: Row,
    stored: StoredResults
  ) => {
    const results = { ...stored };
    for (const [id, { key, formula }] of sources)
      if (formula)
        results[id] = [key, calculateFormula(formula, fields, row, results)];
    return results;
  };

  return {
    formulas: found.map(
      ({ result }): FieldChangePreview['formulas'][number] => result
    ),
    /** `value` is what the row gets in the new column. */
    addRow: (
      row: Row,
      value: FieldValue | undefined,
      stored: StoredResults
    ) => {
      if (found.every(({ result }) => result.stops)) return;
      const { [to.id]: _, ...rest } = row.fields;
      const old = calculate(before, database.fields, row, stored);
      const now = calculate(
        after,
        next.fields,
        { ...row, fields: value ? { ...rest, [to.id]: value } : rest },
        stored
      );
      for (const { id, result } of found) {
        if (result.stops) continue;
        const shown = now[id]![1];
        if (JSON.stringify(old[id]![1]) === JSON.stringify(shown)) continue;
        result[isErrorValue(shown) ? 'errors' : 'changed'] += 1;
      }
    },
  };
};
