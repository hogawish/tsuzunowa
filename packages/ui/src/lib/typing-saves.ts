import type { DebounceStrategy, Transaction } from '@tanstack/react-db';

import { onLeaving } from '@colanode/ui/lib/leaving';

// The same times as for the text of a page.
const WAIT = 500;
const MAX_WAIT = 1200;

/**
 * When to save what is being typed: at the first pause, and while somebody goes
 * on without one, in between, so that a crash takes no more than the last
 * second. One save starts after the one before it has ended. Leaving the page
 * waits for neither.
 */
export const saveWhileTyping = (): DebounceStrategy => {
  let commit: (() => Transaction) | null = null;
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving = 0;
  let stopWatching = () => {};

  const stop = () => {
    clearTimeout(timer);
    commit = null;
    stopWatching();
  };

  const save = (isLeaving = false) => {
    // The end of the save that is running starts this one, if there is time.
    if (!commit || (saving > 0 && !isLeaving)) return;
    const run = commit;
    stop();
    let saved: Transaction;
    try {
      saved = run();
    } catch {
      // A change next to it failed and took this one back. That was reported.
      return;
    }
    saving++;
    const end = () => {
      saving--;
      if (commit) wait();
    };
    saved.isPersisted.promise.then(end, end);
  };

  const wait = () => {
    clearTimeout(timer);
    const left = since + MAX_WAIT - Date.now();
    timer = setTimeout(() => save(), Math.max(0, Math.min(WAIT, left)));
  };

  return {
    _type: 'debounce',
    options: { wait: WAIT },
    execute: (next) => {
      if (!commit) {
        since = Date.now();
        stopWatching = onLeaving(() => save(true));
      }
      commit = next as unknown as () => Transaction;
      wait();
    },
    cleanup: stop,
  };
};
