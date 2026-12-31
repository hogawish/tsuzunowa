import { useMemo } from 'react';

import type { KeptValue } from '@colanode/client/types';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';

const none: KeptValue[] = [];

/** What this person entered in a node and has yet to choose or give up. */
export const useKeptValues = (nodeId: string, enabled = true): KeptValue[] => {
  const { userId } = useWorkspace();
  const { data } = useLiveQuery(
    { type: 'kept.values.list', userId },
    { enabled: enabled && !!userId, staleTime: Infinity }
  );
  return useMemo(() => {
    const own = data?.filter((kept) => kept.nodeId === nodeId);
    return own?.length ? own : none;
  }, [data, nodeId]);
};
