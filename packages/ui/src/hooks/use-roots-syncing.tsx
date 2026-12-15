import { and, eq, like, useLiveQuery } from '@tanstack/react-db';

import { collections } from '@colanode/ui/collections';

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
