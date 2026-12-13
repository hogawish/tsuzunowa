import { QueryClient } from '@tanstack/react-query';

const mountedClients = new Set<QueryClient>();

export const buildQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        networkMode: 'always',
      },
      mutations: {
        networkMode: 'always',
      },
    },
  });

export const connectQueryClient = (queryClient: QueryClient) => {
  const bus = window.eventBus;
  const colanode = window.colanode;
  mountedClients.add(queryClient);
  const unsubscribeUnusedQuery = (queryKey: readonly unknown[]) => {
    const [key] = queryKey;
    if (typeof key !== 'string') return;
    for (const client of mountedClients) {
      if (client.getQueryState(queryKey)) return;
    }
    void colanode.unsubscribeQuery(key).catch(() => {
      console.warn('Could not unsubscribe a removed query.');
    });
  };
  const subscription = bus.subscribe((event) => {
    if (event.type === 'query.result.updated' && event.id) {
      queryClient.setQueryData([event.id], event.result);
    }
  });

  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'removed') unsubscribeUnusedQuery(event.query.queryKey);
  });

  return () => {
    bus.unsubscribe(subscription);
    unsubscribeCache();
    mountedClients.delete(queryClient);
    const remaining = queryClient.getQueryCache().getAll();
    // StrictMode can reconnect the cache in the same commit. Release worker
    // queries only when no mounted client has claimed their keys.
    queueMicrotask(() => {
      if (mountedClients.has(queryClient)) return;
      for (const { queryKey } of remaining) {
        unsubscribeUnusedQuery(queryKey);
      }
    });
  };
};
