/**
 * How a lost connection is opened again, in milliseconds. The random parts
 * keep the clients of a restarted server from all arriving at once. A shorter
 * `max` gets people back sooner, and a longer one asks less of the server.
 */
export const RECONNECT = {
  /** The first try after a connection that worked. */
  first: [500, 3_000],
  /** After a failed try, doubled each time up to the maximum. */
  base: 2_000,
  max: 30_000,
  /** The network of a whole office can come back in one moment. */
  online: 1_000,
  /** The least time between two tries, for signs that somebody is waiting. */
  gap: 5_000,
  /** A connection that ends sooner than this counts as a failed try. */
  stable: 10_000,
  /** How long a new connection may take to open. */
  open: 15_000,
  /** The wait when the server refuses a try without saying for how long. */
  refused: 15_000,
} as const;

/** How long to wait after this many failed tries in a row. */
export const reconnectDelay = (failures: number): number => {
  if (failures === 0) {
    const [least, most] = RECONNECT.first;
    return least + Math.random() * (most - least);
  }
  const longest = Math.min(RECONNECT.base * 2 ** (failures - 1), RECONNECT.max);
  return longest * (0.5 + Math.random() / 2);
};
