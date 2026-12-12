import * as Comlink from 'comlink';
import { createRoot } from 'react-dom/client';

import { eventBus } from '@colanode/client/lib';
import { AppLoading } from '@colanode/ui/components/app/app-loading';
import { AppStartupError } from '@colanode/ui/components/app/app-startup-error';
import { BrowserNotSupported } from '@colanode/web/components/browser-not-supported';
import { MobileNotSupported } from '@colanode/web/components/mobile-not-supported';
import { ColanodeWorkerApi } from '@colanode/web/lib/types';
import { isMobileDevice, isOpfsSupported } from '@colanode/web/lib/utils';
import { Root } from '@colanode/web/root';
import DedicatedWorker from '@colanode/web/workers/dedicated?worker';

const root = createRoot(document.getElementById('root') as HTMLElement);

async function waitForWorker<T>(
  request: () => Promise<T>,
  onTimeout: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(
            new Error(
              'The local database did not respond. Try the request again.'
            )
          );
        }, 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const initializeApp = async () => {
  root.render(<AppLoading />);
  const isMobile = isMobileDevice();
  if (isMobile) {
    root.render(<MobileNotSupported />);
    return;
  }

  const hasOpfsSupport = await isOpfsSupported();
  if (!hasOpfsSupport) {
    root.render(<BrowserNotSupported />);
    return;
  }

  const worker = new DedicatedWorker();
  let workerFailed = false;
  const showStartupError = () => {
    if (workerFailed) return;
    workerFailed = true;
    worker.terminate();
    root.render(<AppStartupError />);
  };
  const checkOwner = () => {
    void navigator.locks
      .query()
      .then(({ held, pending }) => {
        const ownerExpected = [...(held ?? []), ...(pending ?? [])].some(
          ({ name }) => name === 'colanode'
        );
        if (!ownerExpected) showStartupError();
      })
      .catch(() => {
        // The deadline still rejects the read if lock inspection is unavailable.
      });
  };
  worker.addEventListener('error', showStartupError);
  worker.addEventListener('messageerror', showStartupError);
  worker.addEventListener('message', (event) => {
    if (event.data?.type === 'local_database_worker_failed') showStartupError();
  });
  const workerApi = Comlink.wrap<ColanodeWorkerApi>(worker);
  const windowId = await waitForWorker(
    () => workerApi.getWindowId(),
    showStartupError
  );
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    const broadcast = new BroadcastChannel('colanode');
    broadcast.postMessage({ type: 'window.closed', windowId });
    broadcast.close();
  });

  window.colanode = {
    init: async () => {
      return workerApi.init();
    },
    reset: async () => {
      await workerApi.reset();
      window.location.reload();
    },
    executeMutation: async (input) => {
      return workerApi.executeMutation(input);
    },
    executeQuery: async (input) => {
      return waitForWorker(
        async () => workerApi.executeQuery(input),
        checkOwner
      );
    },
    executeQueryAndSubscribe: async (key, input) => {
      return waitForWorker(
        async () => workerApi.executeQueryAndSubscribe(key, input),
        checkOwner
      );
    },
    saveTempFile: async (file) => {
      return workerApi.saveTempFile(file);
    },
    unsubscribeQuery: async (queryId) => {
      return workerApi.unsubscribeQuery(queryId);
    },
    openExternalUrl: async (url) => {
      window.open(url, '_blank');
    },
    showItemInFolder: async () => {
      // No-op on web
    },
    showFileSaveDialog: async () => undefined,
  };

  window.eventBus = eventBus;

  workerApi.subscribe(
    Comlink.proxy((event) => {
      eventBus.publish(event);
    })
  );

  root.render(<Root />);
};

initializeApp().catch(() => {
  root.render(<AppStartupError />);
});
