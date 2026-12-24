import { useEffect } from 'react';

import { reportRefused } from '@colanode/ui/lib/unsaved-changes';

/**
 * Tells the person what the server refused after it was saved on this device.
 * It is read when the workspace opens as well, because that may have happened
 * while nobody was looking.
 */
export const useRefusedChanges = (userId: string) => {
  useEffect(() => {
    const report = () => {
      window.colanode
        .executeQuery({ type: 'undone.changes.list', userId })
        .then((stored) => reportRefused(userId, stored))
        // They stay on the device and are read again next time.
        .catch(() => {});
    };

    const subscription = window.eventBus.subscribe((event) => {
      if (event.type === 'undone.changes.added' && event.userId === userId)
        report();
    });
    report();
    return () => window.eventBus.unsubscribe(subscription);
  }, [userId]);
};
