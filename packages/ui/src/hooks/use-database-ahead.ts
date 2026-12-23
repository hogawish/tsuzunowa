import { useEffect } from 'react';

import { useDatabaseInView } from '@colanode/ui/contexts/database-in-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useRootsSyncing } from '@colanode/ui/hooks/use-roots-syncing';
import { fetchDatabaseAhead } from '@colanode/ui/lib/database-ahead';

/**
 * Brings in a database on screen, and the view it opens on, when the
 * workspace is still being read and the stream has not reached them.
 */
export const useDatabaseAhead = (databaseId: string, viewId?: string) => {
  const { userId } = useWorkspace();
  const { inView } = useDatabaseInView();
  const syncing = useRootsSyncing(userId);

  useEffect(() => {
    if (!syncing || !inView) return;
    let left = false;
    void fetchDatabaseAhead(
      {
        type: 'database.ahead.fetch',
        userId,
        databaseId,
        definition: { viewId },
      },
      () => left
    );
    return () => {
      left = true;
    };
  }, [syncing, inView, userId, databaseId, viewId]);
};
