import type { DebounceStrategy, Transaction } from '@tanstack/react-db';

// The same times as for the text of a page.
const WAIT = 500;
const MAX_WAIT = 1200;

/**
 * When to save what is being typed: at the first pause, and while somebody goes
 * on without one, in between, so that a crash takes no more than the last
 * second. One save starts after the one before it has ended, and leaving the
 * window does not wait.
 */
export const saveWhileTyping = (): DebounceStrategy => {
  let commit: (() => Transaction) | null = null;
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isSaving = false;

  const stop = () => {
    clearTimeout(timer);
    commit = null;
    document.removeEventListener('visibilitychange', onHide);
  };

  const save = () => {
    // The end of the save that is running starts this one.
    if (!commit || isSaving) return;
    const run = commit;
    stop();
    let saved: Transaction;
    try {
      saved = run();
    } catch {
      // A change next to it failed and took this one back. That was reported.
      return;
    }
    isSaving = true;
    const end = () => {
      isSaving = false;
      if (commit) wait();
    };
    saved.isPersisted.promise.then(end, end);
  };

  const wait = () => {
    clearTimeout(timer);
    const left = since + MAX_WAIT - Date.now();
    timer = setTimeout(save, Math.max(0, Math.min(WAIT, left)));
  };

  const onHide = () => {
    if (document.visibilityState === 'hidden') save();
  };

  return {
    _type: 'debounce',
    options: { wait: WAIT },
    execute: (next) => {
      if (!commit) {
        since = Date.now();
        document.addEventListener('visibilitychange', onHide);
      }
      commit = next as unknown as () => Transaction;
      wait();
    },
    cleanup: stop,
  };
};
