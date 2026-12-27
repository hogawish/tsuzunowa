import { useCallback, useRef, useSyncExternalStore } from 'react';

import type { LocalRecordNode } from '@colanode/client/types';
import type { NodesCollection } from '@colanode/ui/collections/nodes';

/**
 * Keeps which rows were read and their order, and shows each of them as the
 * collection has it now. A value being typed is in the collection at once, but
 * in the local database only after it is saved: a box showing what was read
 * would go back to the old text at every key.
 */
export const useCurrentRows = (
  nodes: NodesCollection,
  rows: LocalRecordNode[]
): LocalRecordNode[] => {
  const last = useRef(rows);

  const subscribe = useCallback(
    (onChange: () => void) => {
      if (rows.length === 0) return () => {};
      const ids = new Set(rows.map((row) => row.id));
      const subscription = nodes.subscribeChanges((changes) => {
        if (changes.some(({ key }) => ids.has(String(key)))) onChange();
      });
      return () => subscription.unsubscribe();
    },
    [nodes, rows]
  );

  const read = () => {
    const current = rows.map(
      (row) => (nodes.get(row.id) as LocalRecordNode | undefined) ?? row
    );
    // The same list as before unless a row in it is another one.
    if (
      current.length !== last.current.length ||
      current.some((row, index) => row !== last.current[index])
    )
      last.current = current;
    return last.current;
  };

  return useSyncExternalStore(subscribe, read, read);
};
