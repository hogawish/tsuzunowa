import { useParams } from '@tanstack/react-router';

import { SyncStatus } from '@colanode/ui/components/ui/sync-status';
import { useActivePageSync } from '@colanode/ui/contexts/active-page-sync';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useNotUpToDate } from '@colanode/ui/hooks/use-not-up-to-date';
import { useServerConnection } from '@colanode/ui/hooks/use-server-connection';

export const WorkspaceSyncStatus = () => {
  const pageId = useParams({
    strict: false,
    select: (params) => params.pageId ?? params.nodeId,
  });
  const page = useActivePageSync(pageId);
  const connection = useServerConnection();
  const { userId } = useWorkspace();
  const isOutdated = useNotUpToDate(
    userId,
    connection !== 'connected' || page?.body === 'local'
  );
  return (
    <SyncStatus connection={connection} page={page} isOutdated={isOutdated} />
  );
};
