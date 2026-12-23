import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

/** Whether the space the database in context is in is still being read. */
export const useDatabaseSyncing = (): boolean => {
  const { userId } = useWorkspace();
  const database = useDatabase();
  const [caughtUp] = useMetadata<boolean>(
    'sync.root',
    database.rootId && !database.shared
      ? `${userId}.${database.rootId}`
      : undefined
  );
  return !database.shared && caughtUp === false;
};
