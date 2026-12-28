import { useEffect, useState } from 'react';

const RETRY_DELAYS = [1_000, 3_000, 10_000];
const LAST_RETRY_DELAY = 30_000;

export type ArchivedContents = 'loading' | 'ready' | 'offline';

/**
 * Reads what an archived item holds for as long as it is open. It is not kept
 * on this device otherwise.
 */
export const useArchivedContents = (
  userId: string,
  nodeId: string,
  archived: boolean
): ArchivedContents => {
  const key = `${userId}.${nodeId}`;
  const [state, setState] = useState<{
    key: string;
    status: ArchivedContents;
  }>();
  useEffect(() => {
    if (!archived) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (attempt: number) => {
      let isRead = false;
      try {
        const result = await window.colanode.executeMutation({
          type: 'node.archive',
          action: 'open',
          userId,
          nodeId,
        });
        isRead =
          result.success &&
          result.output.action === 'open' &&
          result.output.status !== 'failed';
      } catch {
        // No answer. It is asked again below.
      }
      if (left) return;
      setState({ key, status: isRead ? 'ready' : 'offline' });
      if (!isRead)
        timer = setTimeout(
          () => void ask(attempt + 1),
          RETRY_DELAYS[attempt] ?? LAST_RETRY_DELAY
        );
    };
    void ask(0);
    return () => {
      left = true;
      clearTimeout(timer);
      setState(undefined);
    };
  }, [userId, nodeId, key, archived]);
  return state?.key === key ? state.status : 'loading';
};
