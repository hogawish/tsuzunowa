import { useEffect, useState } from 'react';

// A new connection or the newest text of a page mostly takes less.
const NOTICE_DELAY = 5000;
// A stream that cannot go on says so every minute, unless its tab is gone.
const BLOCKED_FOR = 150_000;

/** Whether something has been so for longer than it normally takes. */
const useLasting = (is: boolean) => {
  const [lasts, setLasts] = useState(false);
  useEffect(() => {
    if (!is) return;
    const timer = setTimeout(() => setLasts(true), NOTICE_DELAY);
    return () => {
      clearTimeout(timer);
      setLasts(false);
    };
  }, [is]);
  return is && lasts;
};

/** Whether changes from the server arrive but cannot be stored here. */
export const useSyncBlocked = (userId: string) => {
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    const streams = new Map<string, ReturnType<typeof setTimeout>>();
    const clear = (id: string) => {
      clearTimeout(streams.get(id));
      streams.delete(id);
      setBlocked(streams.size > 0);
    };
    const subscription = window.eventBus?.subscribe((event) => {
      if (event.type === 'sync.blocked' && event.userId === userId) {
        const { streamId } = event;
        clearTimeout(streams.get(streamId));
        streams.set(
          streamId,
          setTimeout(() => clear(streamId), BLOCKED_FOR)
        );
        setBlocked(true);
      } else if (event.type === 'sync.blocked.cleared') {
        clear(event.streamId);
      }
    });
    return () => {
      if (subscription) window.eventBus.unsubscribe(subscription);
      for (const timer of streams.values()) clearTimeout(timer);
      setBlocked(false);
    };
  }, [userId]);
  return blocked;
};

/** Whether what is on the screen may be older than what others have. */
export const useNotUpToDate = (userId: string, isWaiting: boolean) => {
  const isLate = useLasting(isWaiting);
  return useSyncBlocked(userId) || isLate;
};
