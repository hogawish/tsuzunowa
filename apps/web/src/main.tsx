import { createRoot } from 'react-dom/client';

import { eventBus } from '@colanode/client/lib';
import { syncMetricsWorkerName } from '@colanode/client/lib/sync-metrics';
import { AppLoading } from '@colanode/ui/components/app/app-loading';
import { AppStartupError } from '@colanode/ui/components/app/app-startup-error';
import { BrowserNotSupported } from '@colanode/web/components/browser-not-supported';
import { MobileNotSupported } from '@colanode/web/components/mobile-not-supported';
import { LocalDatabaseConnection } from '@colanode/web/lib/local-database-connection';
import { installSyncMetrics } from '@colanode/web/lib/sync-metrics';
import { isMobileDevice, isOpfsSupported } from '@colanode/web/lib/utils';
import { Root } from '@colanode/web/root';
import DedicatedWorker from '@colanode/web/workers/dedicated?worker';

const root = createRoot(document.getElementById('root') as HTMLElement);

const initializeApp = async () => {
  root.render(<AppLoading />);
  if (isMobileDevice()) {
    root.render(<MobileNotSupported />);
    return;
  }
  if (!(await isOpfsSupported())) {
    root.render(<BrowserNotSupported />);
    return;
  }

  let mounted = false;
  const syncMetrics = installSyncMetrics(() =>
    connection.call((api) => api.readSyncMetrics())
  );
  const connection = new LocalDatabaseConnection(
    () =>
      new DedicatedWorker(
        syncMetrics ? { name: syncMetricsWorkerName } : undefined
      ),
    (event) => eventBus.publish(event),
    (status) => {
      if (!mounted) return;

      root.render(
        <>
          <Root />
          {status !== 'ready' && (
            <div
              className="fixed inset-x-0 bottom-0 z-50 bg-background p-3 text-center shadow"
              role="status"
            >
              {status === 'connecting' ? (
                'Reconnecting to the local database…'
              ) : (
                <>
                  Local database unavailable.
                  <button
                    type="button"
                    className="ml-2 underline"
                    onClick={() => void connection.retry().catch(() => {})}
                  >
                    Retry
                  </button>
                </>
              )}
            </div>
          )}
        </>
      );
    }
  );
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) connection.close();
  });

  window.colanode = {
    recordNodeVisit: syncMetrics?.visit,
    recordDocumentRead: syncMetrics?.documentRead,
    init: () => connection.connect(),
    reset: async () => {
      await connection.call((api) => api.reset(), true);
      window.location.reload();
    },
    executeMutation: (input) =>
      connection.call((api) => api.executeMutation(input), true),
    executeQuery: (input) => connection.call((api) => api.executeQuery(input)),
    executeQueryAndSubscribe: (key, input) => connection.subscribe(key, input),
    saveTempFile: (file) =>
      connection.call((api) => api.saveTempFile(file), true),
    unsubscribeQuery: (key) => connection.unsubscribe(key),
    openExternalUrl: async (url) => {
      window.open(url, '_blank');
    },
    showItemInFolder: async () => {
      // No-op on web
    },
    showFileSaveDialog: async () => undefined,
  };

  window.eventBus = eventBus;
  await connection.connect();
  mounted = true;
  root.render(
    <>
      <Root />
    </>
  );
};

initializeApp().catch(() => {
  root.render(<AppStartupError />);
});
