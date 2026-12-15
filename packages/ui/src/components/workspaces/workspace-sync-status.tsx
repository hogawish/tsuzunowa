import { useParams } from '@tanstack/react-router';

import { SyncStatus } from '@colanode/ui/components/ui/sync-status';
import { useActivePageSync } from '@colanode/ui/contexts/active-page-sync';
import { useServerConnection } from '@colanode/ui/hooks/use-server-connection';

export const WorkspaceSyncStatus = () => {
  const pageId = useParams({
    strict: false,
    select: (params) => params.pageId ?? params.nodeId,
  });
  const page = useActivePageSync(pageId);
  const connection = useServerConnection();
  return <SyncStatus connection={connection} page={page} />;
};
