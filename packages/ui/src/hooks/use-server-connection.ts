import { useSyncExternalStore } from 'react';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';

const subscribe = (notify: () => void) => {
  window.addEventListener('offline', notify);
  window.addEventListener('online', notify);
  return () => {
    window.removeEventListener('offline', notify);
    window.removeEventListener('online', notify);
  };
};
const online = () => navigator.onLine;
export function useServerConnection() {
  const { userId } = useWorkspace();
  const reachable = useSyncExternalStore(subscribe, online);
  const socket = useLiveQuery(
    { type: 'workspace.connection', userId },
    {
      enabled: !!userId,
      gcTime: 0,
      retry: false,
      staleTime: Infinity,
    }
  );
  if (!reachable) return 'disconnected';
  if (socket.isError || typeof socket.data !== 'boolean') return 'checking';
  return socket.data ? 'connected' : 'disconnected';
}
