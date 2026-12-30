/**
 * Thrown while a batch is prepared, when the server will not answer more
 * requests from this device for now. The stream asks for the batch again
 * later. It is no failure: nothing is wrong with the batch.
 */
export class SyncWaitError extends Error {
  constructor(public readonly delay: number) {
    super(`Synchronization goes on in ${delay} ms.`);
    this.name = 'SyncWaitError';
  }
}

/** Counts requests over the last minute. */
export class RequestPace {
  private readonly times: number[] = [];

  constructor(private readonly perMinute: number) {}

  /** How long to wait before the next request, or 0 after counting it. */
  public take(now = Date.now()): number {
    while (this.times.length > 0 && now - this.times[0]! >= 60_000) {
      this.times.shift();
    }
    if (this.times.length >= this.perMinute) {
      return this.times[0]! + 60_000 - now;
    }
    this.times.push(now);
    return 0;
  }
}
