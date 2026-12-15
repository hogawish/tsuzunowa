import { eq, useLiveQuery } from '@tanstack/react-db';

import { collections } from '@colanode/ui/collections';

// True while at least one space is known not to have been read in full yet.
// The sync service records that per space, and the reader's screen depends on
// it: a node that has not arrived must not be reported as a node that does not
// exist.
//
// Only a space that is known to be behind counts. A space nothing has been
// recorded for is not treated as pending, so a node that really is gone still
// says so instead of waiting forever.
export const useRootsSyncing = (userId?: string): boolean => {
  const query = useLiveQuery((q) =>
    q
      .from({ metadata: collections.metadata })
      .where(({ metadata }) => eq(metadata.namespace, 'sync.root'))
      .select(({ metadata }) => ({
        key: metadata.key,
        value: metadata.value,
      }))
  );

  const rows = query.data;
  if (!rows) {
    return false;
  }

  return rows.some(
    (row) =>
      (userId === undefined || row.key.startsWith(`${userId}.`)) &&
      row.value !== 'true'
  );
};
