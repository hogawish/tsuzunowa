interface DeferredLoad {
  load: () => void;
  /** Whether the reads that content on screen is waiting for still run. */
  isBusy: () => boolean;
  /** How far it is from what the reader sees, in pixels. */
  distance: () => number;
}

// Long enough for one read to hand over to the next (a view, then its rows)
// without something off screen slipping in between them.
const QUIET_MS = 60;
const IDLE_TIMEOUT_MS = 2_000;

const waiting = new Set<DeferredLoad>();
let scheduled = false;

// The editor mounts its blocks in no particular order, and the reader may have
// scrolled since, so ask where each one is now.
const nearest = () => {
  let found: DeferredLoad | undefined;
  let shortest = Infinity;
  for (const item of waiting) {
    const distance = item.distance();
    if (!found || distance < shortest) {
      found = item;
      shortest = distance;
    }
  }
  return found;
};

const whenIdle = (callback: () => void) => {
  if (typeof window.requestIdleCallback === 'function')
    window.requestIdleCallback(callback, { timeout: IDLE_TIMEOUT_MS });
  else setTimeout(callback, 1);
};

const schedule = () => {
  if (scheduled || waiting.size === 0) return;
  scheduled = true;
  setTimeout(
    () =>
      whenIdle(() => {
        scheduled = false;
        const next = nearest();
        if (next && !next.isBusy()) {
          waiting.delete(next);
          next.load();
        }
        schedule();
      }),
    QUIET_MS
  );
};

/**
 * Load something off screen once everything on screen has been read, one item
 * at a time, nearest first. It is put off rather than left out: find in page and printing
 * only see what has been drawn. Returns a function that withdraws the item.
 */
export const deferLoad = (item: DeferredLoad) => {
  waiting.add(item);
  schedule();
  return () => {
    waiting.delete(item);
  };
};

/** Stop putting anything off, for a reader that needs the whole page. */
export const loadAllDeferred = () => {
  const items = [...waiting];
  waiting.clear();
  items.forEach((item) => item.load());
};
