import { useState } from 'react';

import { Button } from '@colanode/ui/components/ui/button';
import { useApp } from '@colanode/ui/contexts/app';

const storageKey = (documentId: string) => `unreadable-body:${documentId}`;

/** Whether the page was the same before this window was loaded. */
const wasReloaded = (documentId: string) => {
  try {
    const key = storageKey(documentId);
    const load = String(performance.timeOrigin);
    const seen = sessionStorage.getItem(key);
    if (seen === null) sessionStorage.setItem(key, load);
    return seen !== null && seen !== load;
  } catch {
    return false;
  }
};

/** The body can be read again: another time, reloading may help. */
export const forgetUnreadableBody = (documentId: string) => {
  try {
    sessionStorage.removeItem(storageKey(documentId));
  } catch {
    // Without storage nothing was kept.
  }
};

export const UnreadableBodyNotice = ({
  documentId,
}: {
  documentId: string;
}) => {
  const isWeb = useApp().type === 'web';
  const [reloaded] = useState(() => wasReloaded(documentId));
  return (
    <div
      role="alert"
      className="mb-4 flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm"
    >
      <p className="min-w-0 flex-1 basis-64">
        Part of this page cannot be shown here, so the page cannot be edited for
        now. Nothing is lost.{' '}
        {!isWeb
          ? 'It was probably made with a newer version. Update the app to see it.'
          : reloaded
            ? 'Reloading did not help. If “A new version is ready” appears at the bottom of the window, choose Reload there. Otherwise, ask the person who runs this server.'
            : 'It was probably made with a newer version. Reload to get it.'}
      </p>
      {isWeb && !reloaded && (
        <Button size="sm" onClick={() => window.location.reload()}>
          Reload
        </Button>
      )}
    </div>
  );
};
