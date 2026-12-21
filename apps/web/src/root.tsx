// A workaround to make the globals.css file work in the web app
import '../../../packages/ui/src/styles/globals.css';

import { useRegisterSW } from 'virtual:pwa-register/react';

import { App } from '@colanode/ui';

export const Root = () => {
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisterError(error) {
      console.log('SW registration error', error);
    },
  });

  return (
    <>
      <App type="web" />
      {needRefresh && (
        <div
          className="fixed inset-x-0 bottom-0 z-50 bg-background p-3 text-center shadow"
          role="status"
        >
          A new version is ready.
          <button
            type="button"
            className="ml-2 underline"
            onClick={() => void updateServiceWorker()}
          >
            Reload
          </button>
          <button
            type="button"
            className="ml-2 underline"
            onClick={() => setNeedRefresh(false)}
          >
            Not now
          </button>
        </div>
      )}
    </>
  );
};
