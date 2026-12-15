import {
  createContext,
  PropsWithChildren,
  useCallback,
  useContext,
  useState,
} from 'react';

import {
  SyncIndicator,
  SyncIndicatorState,
} from '@colanode/ui/components/ui/sync-indicator';

export type ActivePageSync = Partial<SyncIndicatorState> & {
  pageId: string;
  body:
    | 'loading'
    | 'waiting'
    | 'unavailable'
    | 'empty'
    | 'local'
    | 'ready'
    | 'failed'
    | 'denied';
  edits: 'pending' | 'failed' | 'clear' | 'unknown';
  checkedAt?: number;
  retry?: () => void;
};

type PublishPageSync = (source: symbol, status: ActivePageSync | null) => void;

const ActivePageSyncContext = createContext<
  ReadonlyMap<symbol, ActivePageSync>
>(new Map());
const PublishPageSyncContext = createContext<PublishPageSync | null>(null);

export const ActivePageSyncProvider = ({ children }: PropsWithChildren) => {
  const [statuses, setStatuses] = useState<ReadonlyMap<symbol, ActivePageSync>>(
    () => new Map()
  );
  const publish = useCallback<PublishPageSync>((source, status) => {
    setStatuses((current) => {
      if (status === null && !current.has(source)) return current;
      const next = new Map(current);
      if (status) next.set(source, status);
      else next.delete(source);
      return next;
    });
  }, []);
  return (
    <PublishPageSyncContext.Provider value={publish}>
      <ActivePageSyncContext.Provider value={statuses}>
        {children}
      </ActivePageSyncContext.Provider>
    </PublishPageSyncContext.Provider>
  );
};

export const usePublishPageSync = () => {
  const publish = useContext(PublishPageSyncContext);
  const [source] = useState(() => Symbol());
  const publishStatus = useCallback(
    (status: ActivePageSync | null) => publish?.(source, status),
    [publish, source]
  );
  return publish ? publishStatus : null;
};

export const useActivePageSync = (pageId?: string) => {
  const statuses = useContext(ActivePageSyncContext);
  let active: ActivePageSync | undefined;
  for (const status of statuses.values()) {
    if (status.pageId === pageId) active = status;
  }
  return active;
};

export const ActivePageSyncIndicator = ({ pageId }: { pageId: string }) => {
  const status = useActivePageSync(pageId);
  return status?.kind && status.message ? (
    <SyncIndicator kind={status.kind} message={status.message} compact />
  ) : null;
};
