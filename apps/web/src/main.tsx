import { useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import { eventBus } from '@colanode/client/lib';
import { syncMetricsWorkerName } from '@colanode/client/lib/sync-metrics';
import { AppLoading } from '@colanode/ui/components/app/app-loading';
import { AppStartupError } from '@colanode/ui/components/app/app-startup-error';
import { openExternalUrl } from '@colanode/ui/lib/external-url';
import { returnFromProvider } from '@colanode/ui/lib/provider-sign-in';
import { BrowserNotSupported } from '@colanode/web/components/browser-not-supported';
import { LocalDatabaseConnection } from '@colanode/web/lib/local-database-connection';
import { installRenderDiagnostics } from '@colanode/web/lib/render-diagnostics';
import { installSyncMetrics } from '@colanode/web/lib/sync-metrics';
import { isOpfsSupported } from '@colanode/web/lib/utils';
import { Root } from '@colanode/web/root';
import DedicatedWorker from '@colanode/web/workers/dedicated?worker';

// The app that opens a server learns from this that pages can be moved here. A
// web app that does not ask is too old for it.
window.tsuzunowaMoves?.list().catch(() => {});

const diagnostics = installRenderDiagnostics();
diagnostics.mark('entry');

const root = createRoot(document.getElementById('root') as HTMLElement);

function StartupLoading() {
  useLayoutEffect(() => {
    diagnostics.mark('loading-commit');
  }, []);
  return <AppLoading />;
}

function createWorker(measureSync: boolean) {
  const worker = new DedicatedWorker(
    measureSync ? { name: syncMetricsWorkerName } : undefined
  );
  if (diagnostics.enabled) {
    diagnostics.mark('worker-created');
    worker.addEventListener('message', ({ data }) => {
      if (data?.type === 'tsuzunowa:diagnostics') {
        diagnostics.mark('worker-' + data.stage, data.at);
      } else if (data?.type === 'local_database_worker_failed') {
        diagnostics.mark('worker-unavailable');
      }
    });
    worker.addEventListener('error', () => diagnostics.mark('worker-error'));
    worker.addEventListener('messageerror', () =>
      diagnostics.mark('worker-message-error')
    );
    worker.postMessage({ type: 'tsuzunowa:diagnostics-enable' });
  }
  return worker;
}

const initializeApp = async () => {
  root.render(<StartupLoading />);
  if (!(await diagnostics.track('opfs-check', isOpfsSupported()))) {
    root.render(<BrowserNotSupported />);
    return;
  }

  diagnostics.mark('opfs-supported');
  let mounted = false;
  const syncMetrics = installSyncMetrics(() =>
    connection.call((api) => api.readSyncMetrics())
  );
  const connection = new LocalDatabaseConnection(
    () => createWorker(syncMetrics !== undefined),
    (event) => eventBus.publish(event),
    (status) => {
      diagnostics.mark('connection-' + status);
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
                  Local database unavailable. If another tab is unresponsive,
                  close it and try again.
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
    // Kept for the back button, the page stops like a frozen one.
    if (event.persisted) connection.suspend();
    else connection.close();
  });
  document.addEventListener('freeze', () => connection.suspend());
  document.addEventListener('resume', () => connection.resume());
  // A page on screen runs, whatever the browser said before.
  window.addEventListener('pageshow', () => connection.resume());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') connection.resume();
  });

  window.colanode = {
    recordNodeVisit: syncMetrics?.visit,
    recordDocumentRead: syncMetrics?.documentRead,
    markRenderStage: diagnostics.enabled ? diagnostics.mark : undefined,
    init: () => connection.connect(),
    reset: async () => {
      await connection.call((api) => api.reset(), true);
      window.location.reload();
    },
    executeMutation: (input) => connection.change(input),
    executeQuery: (input) =>
      diagnostics.track(
        'read',
        connection.call((api) => api.executeQuery(input))
      ),
    executeQueryAndSubscribe: (key, input) =>
      diagnostics.track(
        input.type === 'document.state.get' ||
          input.type === 'document.updates.list'
          ? input.type
          : 'subscribe',
        connection.subscribe(key, input)
      ),
    saveTempFile: (file) => connection.saveTempFile(file),
    unsubscribeQuery: (key) => connection.unsubscribe(key),
    openExternalUrl: async (url) => {
      openExternalUrl(url);
    },
    showItemInFolder: async () => {
      // No-op on web
    },
    showFileSaveDialog: async () => undefined,
  };

  window.eventBus = eventBus;
  await diagnostics.track('connect', connection.connect());
  diagnostics.mark('root-requested');
  mounted = true;
  root.render(
    <>
      <Root />
    </>
  );
};

// The window that a sign-in provider sent back only passes on its answer.
if (!returnFromProvider())
  initializeApp().catch(() => {
    diagnostics.mark('startup-error');
    root.render(<AppStartupError />);
  });
