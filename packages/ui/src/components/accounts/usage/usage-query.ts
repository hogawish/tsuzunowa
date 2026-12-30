import type { QueryClient } from '@tanstack/react-query';

/** What every part of the usage page has in common. */
export const usageQuery = {
  retry: false,
  refetchInterval: 300_000,
  meta: { serverUsage: true },
} as const;

/** The parts load on their own, but are refreshed together. */
export const refreshUsage = (client: QueryClient) =>
  client.refetchQueries({
    type: 'active',
    predicate: ({ meta }) => meta?.serverUsage === true,
  });
