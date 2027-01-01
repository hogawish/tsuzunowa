const callbacks = new Set<() => void>();

// One that is added meanwhile runs too: what was being typed is handed over
// first, and that starts a save that would otherwise wait for a pause.
const run = () => {
  for (const callback of callbacks) callback();
};

const runIfHidden = () => {
  if (document.visibilityState === 'hidden') run();
};

/**
 * Runs something while the page can still save, before it is closed, reloaded,
 * left for another site or put in the background. It can run more than once.
 */
export const onLeaving = (callback: () => void) => {
  if (callbacks.size === 0) {
    // The first of them, while the local database is sure to be there.
    window.addEventListener('beforeunload', run);
    // Before the app lets go of the database at the same event.
    window.addEventListener('pagehide', run, { capture: true });
    document.addEventListener('visibilitychange', runIfHidden);
  }
  callbacks.add(callback);
  return () => {
    if (!callbacks.delete(callback) || callbacks.size > 0) return;
    window.removeEventListener('beforeunload', run);
    window.removeEventListener('pagehide', run, { capture: true });
    document.removeEventListener('visibilitychange', runIfHidden);
  };
};
