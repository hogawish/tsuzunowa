import type { Event } from '@colanode/client/types';
import {
  getRollupSource,
  type DatabaseViewFilterAttributes,
  type DatabaseViewSortAttributes,
  type FieldAttributes,
  type RollupAggregation,
  type RollupCell,
  type RollupFieldAttributes,
  type RollupResults,
} from '@colanode/core';
import { createRefresher } from '@colanode/ui/lib/refresher';

export const rollupAggregationNames: Record<RollupAggregation, string> = {
  count: 'Count rows',
  sum: 'Sum',
  average: 'Average',
  min: 'Minimum',
  max: 'Maximum',
};

const byId = (fields: readonly FieldAttributes[]) =>
  Object.fromEntries(fields.map((field) => [field.id, field]));

/** The rollups that decide which rows a view shows, or in which order. */
export const findRollups = (
  fields: readonly FieldAttributes[],
  filters: readonly DatabaseViewFilterAttributes[],
  sorts: readonly DatabaseViewSortAttributes[] = []
): RollupFieldAttributes[] => {
  const used = new Set([
    ...sorts.map((sort) => sort.fieldId),
    ...filters.flatMap((filter) =>
      filter.type === 'group'
        ? filter.filters.map((child) => child.fieldId)
        : [filter.fieldId]
    ),
  ]);
  return fields.filter(
    (field) => field.type === 'rollup' && used.has(field.id)
  ) as RollupFieldAttributes[];
};

/** The databases whose rows these rollups read. */
export const getRollupDatabaseIds = (
  rollups: readonly RollupFieldAttributes[],
  fields: readonly FieldAttributes[]
): string[] => {
  const known = byId(fields);
  return [
    ...new Set(
      rollups.flatMap(
        (rollup) => getRollupSource(rollup, known)?.databaseId ?? []
      )
    ),
  ];
};

/** Whether an event changes one of these databases, a row in one, or results. */
export const changesDatabaseRows = (
  event: Event,
  databaseIds: readonly string[]
): boolean =>
  event.type === 'record.results.updated' ||
  ((event.type === 'node.created' ||
    event.type === 'node.updated' ||
    event.type === 'node.deleted') &&
    databaseIds.includes(
      event.node.type === 'record' ? event.node.databaseId : event.node.id
    ));

export type RollupValue =
  | { state: 'loading' | 'unavailable' }
  | ({ state: 'ready' } & RollupCell);

const LOADING: RollupValue = { state: 'loading' };
const UNAVAILABLE: RollupValue = { state: 'unavailable' };

/**
 * The rollups of the rows on screen. Every cell asks for its own, and one read
 * answers all of them.
 */
export class RollupStore {
  private readonly rows = new Map<string, Set<() => void>>();
  private readonly values = new Map<string, Map<string, RollupValue>>();
  private readonly refresher: ReturnType<typeof createRefresher>;
  private asked = false;

  constructor(
    private readonly read: (recordIds: string[]) => Promise<RollupResults>
  ) {
    this.refresher = createRefresher(async () => {
      const ids = [...this.rows.keys()];
      if (ids.length === 0) return;
      // On failure the cells keep what they show until the next change.
      const results = await this.read(ids).catch(() => null);
      if (results) this.apply(ids, results);
    });
  }

  public subscribe(recordId: string, listener: () => void) {
    const listeners = this.rows.get(recordId) ?? new Set();
    this.rows.set(recordId, listeners.add(listener));
    if (!this.values.has(recordId) && !this.asked) {
      // The cells of a page appear together. Wait for the last one.
      this.asked = true;
      queueMicrotask(() => {
        this.asked = false;
        this.refresher.run();
      });
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      this.rows.delete(recordId);
      this.values.delete(recordId);
    };
  }

  public get(recordId: string, fieldId: string): RollupValue {
    return this.values.get(recordId)?.get(fieldId) ?? LOADING;
  }

  public refresh() {
    this.refresher.schedule();
  }

  private apply(ids: readonly string[], results: RollupResults) {
    for (const id of ids) {
      const listeners = this.rows.get(id);
      if (!listeners) continue;
      const before = this.values.get(id);
      const after = new Map<string, RollupValue>();
      for (const fieldId of results.unavailable)
        after.set(fieldId, UNAVAILABLE);
      for (const [fieldId, cell] of Object.entries(results.values[id] ?? {})) {
        const known = before?.get(fieldId);
        after.set(
          fieldId,
          known?.state === 'ready' &&
            known.value === cell.value &&
            known.isCalculating === cell.isCalculating
            ? known
            : { state: 'ready', ...cell }
        );
      }
      this.values.set(id, after);
      for (const listener of listeners) listener();
    }
  }
}
