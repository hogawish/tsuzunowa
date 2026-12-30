import { useEffect } from 'react';

// The space a page is in may not have started to arrive when it is opened.
const RETRY_DELAYS = [500, 1_500, 4_000, 10_000];

/**
 * Asks the server for a page that is open but not on this device yet, instead
 * of waiting for the first sync to reach it. It shows when it arrives, and
 * without an answer it still comes with the sync.
 */
export const useNodeAhead = (
  userId: string,
  nodeId: string,
  syncing: boolean
) => {
  useEffect(() => {
    if (!syncing) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (attempt: number) => {
      const result = await window.colanode
        ?.executeMutation({ type: 'node.ahead.fetch', userId, nodeId })
        .catch(() => undefined);
      const delay = RETRY_DELAYS[attempt];
      if (left || delay === undefined) return;
      if (result?.success && result.output.status === 'ready') return;
      timer = setTimeout(() => void ask(attempt + 1), delay);
    };
    void ask(0);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [userId, nodeId, syncing]);
};
