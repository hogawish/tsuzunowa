// The first sync of a large workspace delivers a change for every node. The
// first change after a quiet moment is applied at once; the ones that follow
// are applied together, no more often than this.
const MIN_REST_MS = 50;
const MAX_REST_MS = 1_000;

// Rest this many times longer than the last batch took, drawing included, so
// that most of the time is left for the person using the screen.
const REST_RATIO = 4;

export interface EventBatch<T> {
  add: (item: T) => void;
  /** Applies what is waiting now, for a caller that must not read past it. */
  flush: () => void;
  cancel: () => void;
}

/** Hands over items in the order they arrived, never dropping any. */
export const createEventBatch = <T>(
  apply: (items: T[]) => void
): EventBatch<T> => {
  let waiting: T[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    if (waiting.length === 0) return;
    const items = waiting;
    waiting = [];
    apply(items);
  };

  const run = () => {
    const startedAt = performance.now();
    // The screen is redrawn after this returns and before the next task, so
    // that is when the cost of the batch is known.
    timer = setTimeout(() => {
      const took = performance.now() - startedAt;
      timer = setTimeout(
        () => {
          timer = undefined;
          if (waiting.length > 0) run();
        },
        Math.min(MAX_REST_MS, Math.max(MIN_REST_MS, took * REST_RATIO))
      );
    }, 0);
    flush();
  };

  return {
    add: (item) => {
      waiting.push(item);
      if (timer === undefined) run();
    },
    flush,
    cancel: () => {
      clearTimeout(timer);
      timer = undefined;
      waiting = [];
    },
  };
};
