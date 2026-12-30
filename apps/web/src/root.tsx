// A workaround to make the globals.css file work in the web app
import '../../../packages/ui/src/styles/globals.css';

import { useEffect, useRef, useState } from 'react';
import { useRegisterSW } from 'virtual:pwa-register/react';

import { App } from '@colanode/ui';

const UPDATE_CHECK_INTERVAL = 10 * 60_000;

export const Root = () => {
  const approved = useRef(false);
  const activated = useRef(false);
  const reloading = useRef(false);
  const approvedWorker = useRef<ServiceWorker | undefined>(undefined);
  const registration = useRef<ServiceWorkerRegistration | undefined>(undefined);
  const [waiting, setWaiting] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [newController, setNewController] = useState(false);

  const reloadIfApproved = () => {
    if (approved.current && !reloading.current) {
      reloading.current = true;
      window.location.reload();
    }
  };

  const controllerUpdated = () => {
    activated.current = true;
    setNewController(true);
    setDismissed(false);
    reloadIfApproved();
  };

  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    // Workbox normally reloads on controlling, including in other tabs.
    onNeedReload: controllerUpdated,
    onRegisteredSW(_url, registered) {
      registration.current = registered;
    },
    onRegisterError(error) {
      console.log('SW registration error', error);
    },
  });

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    let controller = navigator.serviceWorker.controller;
    const changed = () => {
      const next = navigator.serviceWorker.controller;
      if (controller && next && controller !== next) controllerUpdated();
      controller = next;
    };
    navigator.serviceWorker.addEventListener('controllerchange', changed);
    return () =>
      navigator.serviceWorker.removeEventListener('controllerchange', changed);
  }, []);

  // A browser looks for a new version only when a page loads, and a tab can
  // stay open for days.
  useEffect(() => {
    let checkedAt = Date.now();
    const check = () => {
      if (
        document.visibilityState === 'hidden' ||
        Date.now() - checkedAt < UPDATE_CHECK_INTERVAL
      )
        return;
      checkedAt = Date.now();
      // Without a connection this fails, and the next check tries again.
      registration.current?.update().catch(() => undefined);
    };
    const timer = setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);

  const sendApproval = () => {
    if (!approved.current) return;
    if (activated.current) {
      reloadIfApproved();
      return;
    }
    const worker = registration.current?.waiting;
    if (approvedWorker.current && worker && approvedWorker.current !== worker) {
      approved.current = false;
      approvedWorker.current = undefined;
      setWaiting(false);
      setDismissed(false);
      return;
    }
    if (worker) {
      approvedWorker.current = worker;
      worker.postMessage({ type: 'SKIP_WAITING' });
    } else if (!registration.current) {
      void updateServiceWorker();
    }
  };

  // A waiting worker can be suspended by the browser. Re-send consent from
  // this tab, and let it check whether other approved tabs have closed.
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(sendApproval, 3_000);
    return () => clearInterval(timer);
  }, [waiting]);

  const approve = () => {
    approved.current = true;
    approvedWorker.current = registration.current?.waiting ?? undefined;
    setWaiting(true);
    sendApproval();
  };

  const defer = () => {
    approved.current = false;
    setWaiting(false);
    setDismissed(true);
    approvedWorker.current?.postMessage({ type: 'CANCEL_UPDATE' });
    approvedWorker.current = undefined;
  };

  return (
    <>
      <App type="web" />
      {(needRefresh || newController) && (
        <div
          className="fixed inset-x-0 bottom-0 z-50 bg-background p-3 text-center shadow"
          role="status"
        >
          {dismissed ? (
            <button
              type="button"
              className="underline"
              onClick={() => setDismissed(false)}
            >
              Update available
            </button>
          ) : (
            <>
              {waiting && !newController
                ? 'Waiting for other tabs. Approve the update there or close them.'
                : 'A new version is ready.'}
              <button
                type="button"
                className="ml-2 underline"
                disabled={waiting}
                onClick={approve}
              >
                Reload
              </button>
              <button type="button" className="ml-2 underline" onClick={defer}>
                Not now
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
};
