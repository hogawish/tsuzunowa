import { createContext, PropsWithChildren, useContext, useState } from 'react';

import {
  SyncIndicator,
  SyncIndicatorState,
} from '@colanode/ui/components/ui/sync-indicator';

type ActivePageSync = SyncIndicatorState & { pageId: string };
type PublishPageSync = (status: ActivePageSync | null) => void;

const ActivePageSyncContext = createContext<ActivePageSync | null>(null);
const PublishPageSyncContext = createContext<PublishPageSync | null>(null);

export const ActivePageSyncProvider = ({ children }: PropsWithChildren) => {
  const [status, publish] = useState<ActivePageSync | null>(null);
  return (
    <PublishPageSyncContext.Provider value={publish}>
      <ActivePageSyncContext.Provider value={status}>
        {children}
      </ActivePageSyncContext.Provider>
    </PublishPageSyncContext.Provider>
  );
};

export const usePublishPageSync = () => useContext(PublishPageSyncContext);

export const ActivePageSyncIndicator = ({ pageId }: { pageId: string }) => {
  const status = useContext(ActivePageSyncContext);
  return status?.pageId === pageId ? (
    <SyncIndicator {...status} compact />
  ) : null;
};
