let last: Promise<unknown> = Promise.resolve();

/** One move at a time, also when two windows are open. */
export const inTurn = async (
  work: () => Promise<void>,
  signal: AbortSignal
) => {
  // Without a secure address the browser has no locks, only this window.
  if (navigator.locks)
    return navigator.locks.request('tsuzunowa-library-move', { signal }, work);
  const turn = last.then(() => {
    signal.throwIfAborted();
    return work();
  });
  last = turn.catch(() => {});
  return turn;
};
