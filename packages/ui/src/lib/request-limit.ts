// Without a time from the server: it counts requests by the minute, and
// asking again costs nothing.
const RETRY_EVERY = 10_000;
// Refused again after waiting this long, it is not worth going on.
const RETRY_FOR = 180_000;
// Nobody keeps a dialog open for longer than this.
const LONGEST_WAIT = 600_000;

/** The server's answer when it takes no more requests for now. */
export class Limited {
  /** @param retryAfter milliseconds to wait, when the server said so. */
  constructor(readonly retryAfter?: number) {}
}

/** The wait was too long, so nothing else can be read for now either. */
export class RequestLimitError extends Error {}

const describeTime = (ms: number) => {
  const count = (value: number, unit: string) =>
    `about ${value} ${unit}${value === 1 ? '' : 's'}`;
  if (ms <= 50_000) return count(Math.ceil(ms / 10_000) * 10, 'second');
  if (ms <= 3_540_000) return count(Math.ceil(ms / 60_000), 'minute');
  return count(Math.ceil(ms / 3_600_000), 'hour');
};

/** Settles like the promise, or fails as soon as the signal is aborted. */
export const untilAborted = <T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<T> => {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
};

export const wait = (ms: number, signal?: AbortSignal) => {
  let timer: ReturnType<typeof setTimeout>;
  return untilAborted(
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
    signal
  ).finally(() => clearTimeout(timer));
};

/**
 * Makes requests that wait out the server's limit. An operation of the client
 * is cut off after half a minute, so the wait has to happen outside it. The
 * limit counts for the device, so all requests made here wait together.
 */
export const createRequestLimit = (
  /** Told what to show while waiting, and null once it goes on. */
  onWait?: (message: string | null) => void
) => {
  let opensAt = 0;
  let known = false;

  const waitUntilOpen = async (signal?: AbortSignal) => {
    const start = performance.now();
    try {
      for (;;) {
        const left = opensAt - performance.now();
        if (left <= 0) return performance.now() - start;
        if (left > LONGEST_WAIT)
          throw new RequestLimitError(
            `The server takes no more requests for ${describeTime(left)}. Please try again later.`
          );
        onWait?.(
          'Waiting until the server takes more requests…' +
            (known ? ` ${describeTime(left)} left.` : '')
        );
        await wait(Math.min(left, 1000), signal);
      }
    } finally {
      if (performance.now() > start) onWait?.(null);
    }
  };

  return async <T>(
    ask: () => Promise<T | Limited>,
    signal?: AbortSignal
  ): Promise<T> => {
    for (let waited = 0; ; ) {
      signal?.throwIfAborted();
      waited += await waitUntilOpen(signal);
      const answer = await untilAborted(ask(), signal);
      if (!(answer instanceof Limited)) return answer;
      const opens =
        performance.now() + Math.max(1000, answer.retryAfter ?? RETRY_EVERY);
      if (opens > opensAt) {
        opensAt = opens;
        known = answer.retryAfter !== undefined;
      }
      if (waited >= RETRY_FOR)
        throw new RequestLimitError(
          'The server takes no more requests for now. Please try again later.'
        );
    }
  };
};
