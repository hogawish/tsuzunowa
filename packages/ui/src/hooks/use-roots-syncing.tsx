import { and, eq, like, useLiveQuery } from '@tanstack/react-db';

import { collections } from '@colanode/ui/collections';
import { useServer } from '@colanode/ui/contexts/server';

// Only explicit pending states from the current workspace count.
export const useRootsSyncing = (userId: string): boolean => {
  const query = useLiveQuery(
    (q) =>
      q
        .from({ metadata: collections.metadata })
        .where(({ metadata }) =>
          and(
            eq(metadata.namespace, 'sync.root'),
            like(metadata.key, `${userId}.%`),
            eq(metadata.value, 'false')
          )
        )
        .select(({ metadata }) => ({ key: metadata.key })),
    [userId]
  );
  return (query.data?.length ?? 0) > 0;
};

/**
 * The roots this device has been given and has not read to the end once.
 * Unlike the above, a root that only waits for a connection is not one.
 */
export const useArrivingRoots = (userId: string): Set<string> => {
  const server = useServer();
  const query = useLiveQuery(
    (q) =>
      q
        .from({ metadata: collections.metadata })
        .where(({ metadata }) =>
          and(
            eq(metadata.namespace, 'sync.root.initial'),
            like(metadata.key, `${userId}.%`),
            eq(metadata.value, 'false')
          )
        )
        .select(({ metadata }) => ({ key: metadata.key })),
    [userId]
  );
  // A server from before node states does not tell when a read is complete.
  if (server.attributes?.nodeStates !== true) return new Set();
  return new Set(
    query.data?.map(({ key }) => key.slice(userId.length + 1)) ?? []
  );
};
