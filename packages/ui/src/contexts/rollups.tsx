import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from 'react';

import {
  isFormula,
  type FieldAttributes,
  type RollupFieldAttributes,
  type RollupResults,
} from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useRefreshedQuery } from '@colanode/ui/hooks/use-refreshed-query';
import {
  changesDatabaseRows,
  getRollupDatabaseIds,
  RollupStore,
} from '@colanode/ui/lib/rollups';

const RollupContext = createContext<{
  store: RollupStore;
  results?: RollupResults;
} | null>(null);

export const RollupProvider = ({
  databaseId,
  fields,
  results,
  children,
}: {
  databaseId: string;
  fields: readonly FieldAttributes[];
  /** What the server worked out, for a reader who has no rows to do it from. */
  results?: RollupResults;
  children: ReactNode;
}) => {
  const { userId } = useWorkspace();
  const store = useMemo(
    () =>
      new RollupStore(async (recordIds) =>
        results
          ? results
          : window.colanode.executeQuery({
              type: 'record.rollup.list',
              userId,
              databaseId,
              recordIds,
            })
      ),
    [userId, databaseId, results]
  );

  const databaseIds = JSON.stringify([
    databaseId,
    ...getRollupDatabaseIds(
      fields.filter((field) => field.type === 'rollup'),
      fields
    ),
  ]);
  // A formula can read any field, and the names of the options of one.
  const settings = JSON.stringify(
    fields.some(isFormula)
      ? fields
      : fields.filter(({ type }) => type === 'rollup' || type === 'relation')
  );
  useEffect(() => {
    if (results) return;
    const ids = JSON.parse(databaseIds) as string[];
    store.refresh();
    const listener = window.eventBus.subscribe((event) => {
      if (
        'workspace' in event &&
        event.workspace.userId === userId &&
        changesDatabaseRows(event, ids)
      )
        store.refresh();
    });
    return () => window.eventBus.unsubscribe(listener);
  }, [store, results, userId, databaseIds, settings]);

  const value = useMemo(() => ({ store, results }), [store, results]);
  return (
    <RollupContext.Provider value={value}>{children}</RollupContext.Provider>
  );
};

const useRollups = () => {
  const context = useContext(RollupContext);
  if (!context) throw new Error('A rollup is shown outside its database.');
  return context;
};

/**
 * Whether a result of these rollups is still being calculated, for any row and
 * not only those on screen.
 */
export const useRollupsChanging = (
  rollups: readonly RollupFieldAttributes[]
): boolean => {
  const { userId } = useWorkspace();
  const database = useDatabase();
  const { results } = useRollups();
  const fieldIds = rollups.map((rollup) => rollup.id);
  const input = {
    type: 'record.rollup.pending' as const,
    userId,
    databaseId: database.id,
    fieldIds,
  };
  const { data } = useRefreshedQuery(
    results || fieldIds.length === 0 ? undefined : input,
    JSON.stringify(input),
    (event) =>
      changesDatabaseRows(event, [
        database.id,
        ...getRollupDatabaseIds(rollups, database.fields),
      ])
  );
  if (!results) return data ?? false;
  return Object.values(results.values).some((cells) =>
    fieldIds.some((id) => cells[id]?.isCalculating)
  );
};

export const useRollup = (recordId: string, fieldId: string) => {
  const { store } = useRollups();
  return useSyncExternalStore(
    useCallback(
      (listener) => store.subscribe(recordId, listener),
      [store, recordId]
    ),
    () => store.get(recordId, fieldId)
  );
};
