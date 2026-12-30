import { createLogger } from '@colanode/server/lib/logger';
import {
  calculateSpace,
  findCalculatedSpaces,
  findChangedSpaces,
} from '@colanode/server/lib/record-results';

const logger = createLogger('server:service:result');

const INTERVAL_MS = 250;
const LONGEST_REST_MS = 5000;

/**
 * Keeps the calculated fields up to date, one space at a time. Several servers
 * can run this: a space is taken by one of them.
 */
class ResultService {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private stopped = true;
  /** Spaces to look at once, whether or not something changed there. */
  private unchecked: Set<string> | undefined;
  private readonly restingUntil = new Map<string, number>();

  public start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule();
  }

  public async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.run().finally(() => this.schedule());
    }, INTERVAL_MS);
  }

  private async run() {
    try {
      // This version can calculate what the one before it did not.
      this.unchecked ??= new Set(await findCalculatedSpaces());
      const changed = new Set([
        ...(await findChangedSpaces()),
        ...this.unchecked,
      ]);
      for (const [rootId, until] of this.restingUntil)
        if (until <= Date.now()) this.restingUntil.delete(rootId);
      for (const rootId of changed) {
        if (this.stopped) return;
        if (!this.restingUntil.has(rootId)) await this.calculate(rootId);
      }
    } catch (error) {
      logger.error(error, 'Could not look for changed spaces');
    }
  }

  private async calculate(rootId: string) {
    const start = Date.now();
    try {
      if (await calculateSpace(rootId)) this.unchecked?.delete(rootId);
    } catch (error) {
      logger.error({ err: error, rootId }, 'Could not calculate a space');
      this.restingUntil.set(rootId, Date.now() + LONGEST_REST_MS);
      return;
    }
    // An import changes a space for minutes. The rest leaves the database to
    // those who save, and the next run takes all that came meanwhile.
    this.restingUntil.set(
      rootId,
      Date.now() + Math.min(LONGEST_REST_MS, 2 * (Date.now() - start))
    );
  }
}

export const resultService = new ResultService();
