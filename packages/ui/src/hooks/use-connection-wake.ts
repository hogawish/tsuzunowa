import { useEffect } from 'react';

/** Tells the app when a lost connection is worth another try right away. */
export const useConnectionWake = () => {
  useEffect(() => {
    const wake = (reason: 'online' | 'shown') =>
      void window.colanode
        .executeMutation({ type: 'connection.wake', reason })
        // It is tried again after a while anyway.
        .catch(() => undefined);
    const online = () => wake('online');
    const shown = () => {
      if (document.visibilityState === 'visible') wake('shown');
    };

    window.addEventListener('online', online);
    window.addEventListener('focus', shown);
    document.addEventListener('visibilitychange', shown);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('focus', shown);
      document.removeEventListener('visibilitychange', shown);
    };
  }, []);
};
