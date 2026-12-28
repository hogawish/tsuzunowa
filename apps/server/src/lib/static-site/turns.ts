import { setImmediate } from 'node:timers/promises';

/** As long as one export may keep everybody else waiting at a time. */
const TURN_MS = 10;
/** Few enough to be sorted within one turn. */
const SORTED_AT_ONCE = 500;

/**
 * Lets the server answer others while an export works on many things in memory.
 * Awaiting something that is already there does not do that.
 */
export type Turns = {
  /** Whether it is time to let others go first. */
  isOver: () => boolean;
  next: () => Promise<void>;
};

export const createTurns = (): Turns => {
  let start = performance.now();
  return {
    isOver: () => performance.now() - start >= TURN_MS,
    next: async () => {
      await setImmediate();
      start = performance.now();
    },
  };
};

/** Goes through a list, however long, one turn after the other. */
export async function* inTurns<T>(
  items: Iterable<T>,
  turns: Turns
): AsyncGenerator<T> {
  for (const item of items) {
    if (turns.isOver()) await turns.next();
    yield item;
  }
}

/** The same order as `sort` gives, which cannot stop halfway. */
export const sortInTurns = async <T>(
  items: readonly T[],
  compare: (a: T, b: T) => number,
  turns: Turns
): Promise<T[]> => {
  let runs: T[][] = [];
  for (let start = 0; start < items.length; start += SORTED_AT_ONCE) {
    if (turns.isOver()) await turns.next();
    runs.push(items.slice(start, start + SORTED_AT_ONCE).sort(compare));
  }
  while (runs.length > 1) {
    const merged: T[][] = [];
    for (let at = 0; at < runs.length; at += 2) {
      const left = runs[at]!;
      const right = runs[at + 1] ?? [];
      const both: T[] = [];
      let [a, b] = [0, 0];
      while (a < left.length && b < right.length) {
        if (both.length % 100 === 0 && turns.isOver()) await turns.next();
        // What is equal stays in the order it came in.
        both.push(compare(left[a]!, right[b]!) <= 0 ? left[a++]! : right[b++]!);
      }
      while (a < left.length) both.push(left[a++]!);
      while (b < right.length) both.push(right[b++]!);
      merged.push(both);
    }
    runs = merged;
  }
  return runs[0] ?? [];
};
