import { useEffect, useState } from 'react';

import type { WorkspaceBrowseQueryInput } from '@colanode/client/queries';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';

export const useBrowseRead = (
  input: WorkspaceBrowseQueryInput
): ReturnType<typeof useQuery<WorkspaceBrowseQueryInput>> => {
  const online = useOnline();
  const { workspaceId, accountId } = useWorkspace();
  const query = useQuery(
    { ...input, offline: !online },
    { gcTime: 0, retry: false, refetchOnWindowFocus: true }
  );
  const refetch = query.refetch;
  useEffect(() => {
    const reconnect = () => void refetch();
    const subscription = window.eventBus.subscribe((event) => {
      if (
        (event.type === 'workspace.updated' ||
          event.type === 'workspace.deleted') &&
        event.workspace.userId === input.userId
      )
        reconnect();
      if (
        event.type === 'account.connection.message.received' &&
        event.accountId === accountId &&
        event.message.type === 'workspace.updated' &&
        event.message.workspaceId === workspaceId
      )
        reconnect();
      if (
        event.type === 'account.connection.opened' &&
        event.accountId === accountId
      )
        reconnect();
    });
    return () => {
      window.eventBus.unsubscribe(subscription);
    };
  }, [input.userId, accountId, workspaceId, refetch]);
  return query;
};

export const useOnline = () => {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    update();
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
};
