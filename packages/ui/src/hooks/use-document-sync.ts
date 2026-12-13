import { useEffect, useState, useSyncExternalStore } from 'react';

const subscribeToConnectivity = (onChange: () => void) => {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
};

const getOnline = () => navigator.onLine;

export const useDocumentSync = (userId: string, documentId: string) => {
  const online = useSyncExternalStore(subscribeToConnectivity, getOnline);
  const [failedEdits, setFailedEdits] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [blockedStream, setBlockedStream] = useState<string | null>(null);

  useEffect(() => {
    const subscription = window.eventBus?.subscribe((event) => {
      if (event.type === 'document.outbox.failed' && event.userId === userId) {
        const failed = event.updates.filter(
          (update) => update.documentId === documentId
        );
        if (failed.length === 0) return;
        setFailedEdits((current) => {
          if (failed.every(({ mutationId }) => current.has(mutationId)))
            return current;
          return new Set([
            ...current,
            ...failed.map(({ mutationId }) => mutationId),
          ]);
        });
      } else if (
        event.type === 'document.outbox.changed' &&
        event.userId === userId &&
        event.documentIds.includes(documentId) &&
        event.syncedMutationIds
      ) {
        const synced = new Set(event.syncedMutationIds);
        setFailedEdits((current) => {
          const remaining = [...current].filter((id) => !synced.has(id));
          return remaining.length === current.size
            ? current
            : new Set(remaining);
        });
      } else if (
        event.type === 'sync.blocked' &&
        event.document?.userId === userId &&
        event.document.documentId === documentId
      ) {
        setBlockedStream(event.streamId);
      } else if (event.type === 'sync.blocked.cleared') {
        setBlockedStream((current) =>
          current === event.streamId ? null : current
        );
      }
    });

    return () => {
      if (subscription) window.eventBus.unsubscribe(subscription);
    };
  }, [userId, documentId]);

  return {
    online,
    editFailed: failedEdits.size > 0,
    readBlocked: blockedStream !== null,
  };
};
