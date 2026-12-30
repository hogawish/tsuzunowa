const SHORTEST_WAIT = 80;
const LONGEST_WAIT = 5000;

/**
 * Runs a read of the local database again after changes, one run at a time.
 * Changes that arrive together, or while a run is on, share the next one.
 *
 * The wait grows with the time a run takes. The same worker saves what people
 * type, and an import can change a row every few milliseconds for minutes: a
 * slow read that started again at once would leave no time for saving.
 */
export const createRefresher = (read: () => Promise<void>) => {
  let stopped = false;
  let running = false;
  let dirty = false;
  let wait = SHORTEST_WAIT;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = async () => {
    if (stopped || running) return;
    running = true;
    dirty = false;
    const start = performance.now();
    try {
      await read();
    } finally {
      wait = Math.min(
        LONGEST_WAIT,
        Math.max(SHORTEST_WAIT, 2 * (performance.now() - start))
      );
      running = false;
      if (dirty) schedule();
    }
  };
  const schedule = () => {
    dirty = true;
    if (stopped || running || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, wait);
  };
  return {
    /** Reads now, or as soon as the current run is over. */
    run: () => {
      if (running) dirty = true;
      else void run();
    },
    schedule,
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
};
