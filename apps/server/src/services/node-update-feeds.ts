import type {
  SyncNodeUpdatesInput,
  SynchronizerInput,
  SynchronizerOutputMessage,
} from '@colanode/core';
import { findSyncReaders } from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import type { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import {
  NODE_UPDATES_AT_ONCE,
  NodeUpdatesSynchronizer,
  type NodeUpdateReads,
} from '@colanode/server/synchronizers/node-updates';
import type {
  NodeCreatedEvent,
  NodeUpdatedEvent,
} from '@colanode/server/types/events';

// The first change after a quiet moment goes out at once. The ones that follow
// go out together, with this rest after each round. It is the same for every
// Space and every device.
const REST_MS = 250;

const FIRST_REREAD_MS = 5;
const LONGEST_REREAD_MS = 2000;

type Output = SynchronizerOutputMessage<SyncNodeUpdatesInput>;

/** The stream of one connection. */
export interface NodeUpdateReader {
  readonly synchronizer: NodeUpdatesSynchronizer;
  /**
   * False when it is reading by itself. It then reads once more after that, so
   * it misses nothing by staying out of the round.
   */
  begin: () => boolean;
  /** Whether it asks to be told when there is nothing to read. */
  readonly wantsAnswer: () => boolean;
  /** Whether it was let in without a look at what its user may see. */
  readonly isNew: () => boolean;
  /**
   * What the round found, and what the user may see of the Space as in
   * `getRootSyncAccess`. That is undefined when nothing had to be asked.
   */
  end: (output: Output | null, access?: boolean | string) => void;
}

const logger = createLogger('server:service:node-update-feeds');

/** The cursor of a stream that applied this and then has all there was. */
export const findEnd = ({ items }: Output) =>
  items.length < NODE_UPDATES_AT_ONCE ? items.at(-1)?.cursor : undefined;

/**
 * The streams of one Space. A change wakes all of them together, so those that
 * have come equally far share one read, and one question tells who of them may
 * see the Space.
 */
class NodeUpdateFeed {
  private readonly readers = new Set<NodeUpdateReader>();
  private round?: Promise<void>;
  private rest?: NodeJS.Timeout;
  private reread?: NodeJS.Timeout;
  private rereadDelay = FIRST_REREAD_MS;
  private changed = false;
  private lastEventAt = -Infinity;

  constructor(
    private readonly workspaceId: string,
    private readonly rootId: string,
    private readonly onEmpty: () => void
  ) {}

  public add(reader: NodeUpdateReader) {
    this.readers.add(reader);
  }

  public remove(reader: NodeUpdateReader) {
    this.readers.delete(reader);
    this.dropIfEmpty();
  }

  /**
   * A stream read by itself and came to the end. While changes keep coming
   * there is always one more, so without a rest it would never come to wait.
   */
  public readAlone() {
    if (!this.isBusy && performance.now() - this.lastEventAt <= REST_MS)
      this.startRest();
  }

  /** Whether there is a next round that a stream can wait for. */
  public get isBusy() {
    return this.round !== undefined || this.rest !== undefined;
  }

  public async publish() {
    this.lastEventAt = performance.now();
    await this.wake();
  }

  /** Resolves with the round, or at once when that is still to come. */
  public async wake() {
    this.changed = true;
    if (!this.isBusy) await this.start();
  }

  /** What the streams wait for can end without an event. */
  public wakeWhenReleased() {
    if (this.reread) return;
    const delay = this.rereadDelay;
    this.rereadDelay = Math.min(delay * 2, LONGEST_REREAD_MS);
    this.reread = setTimeout(() => {
      this.reread = undefined;
      // While many write, something is nearly always held. The rest stays.
      void this.wake();
    }, delay);
    this.reread.unref();
  }

  private dropIfEmpty() {
    if (this.readers.size > 0) return;
    clearTimeout(this.reread);
    this.reread = undefined;
    // During a rest most of them are away, applying what they were sent.
    if (!this.isBusy) this.onEmpty();
  }

  private start() {
    this.round = this.run();
    return this.round;
  }

  private async run() {
    let sent = false;
    do {
      this.changed = false;
      try {
        const found = await this.deliver();
        sent = found.sent;
        if (found.isHeld) this.wakeWhenReleased();
        else this.rereadDelay = FIRST_REREAD_MS;
      } catch (error) {
        logger.warn(error, 'Could not hand out changes');
        this.wakeWhenReleased();
        break;
      }
    } while (this.changed && !sent);
    this.round = undefined;
    // Without a rest nobody would read together with the others next time.
    if (sent) this.startRest();
    else this.dropIfEmpty();
  }

  private startRest() {
    this.rest = setTimeout(() => {
      this.rest = undefined;
      if (this.changed && this.readers.size > 0) void this.start();
      else this.dropIfEmpty();
    }, REST_MS).unref();
  }

  private findAccess(readers: NodeUpdateReader[]) {
    return findSyncReaders(
      this.workspaceId,
      this.rootId,
      this.rootId,
      readers.map(({ synchronizer }) => synchronizer.user.userId)
    );
  }

  private async deliver() {
    let left = [...this.readers].filter((reader) => reader.begin());
    const end = (
      reader: NodeUpdateReader,
      output: Output | null,
      access?: boolean | string
    ) => {
      left = left.filter((other) => other !== reader);
      reader.end(output, access);
    };
    try {
      const isNew = left.filter((reader) => reader.isNew());
      if (isNew.length > 0) {
        const allowed = await this.findAccess(isNew);
        for (const reader of isNew)
          if (!allowed.has(reader.synchronizer.user.userId))
            end(reader, null, false);
      }

      const reads: NodeUpdateReads = new Map();
      const found = await Promise.all(
        left.map(async (reader) => {
          try {
            const output = await reader.synchronizer.fetchData(reads);
            return { reader, output, again: reader.synchronizer.isHeld };
          } catch (error) {
            // The others go on. This one still waits, and is read for again.
            logger.warn(error, 'Could not read changes');
            return { reader, output: null, again: true, failed: true };
          }
        })
      );
      const isHeld = found.some(({ again }) => again);

      // Asked after the rows were read, so nobody gets them who may no longer.
      const answered = found.filter(
        ({ reader, output, failed }) =>
          output || (reader.wantsAnswer() && !failed)
      );
      const allowed = await this.findAccess(
        answered.map(({ reader }) => reader)
      );
      for (const { reader, output } of answered)
        end(
          reader,
          output,
          allowed.get(reader.synchronizer.user.userId) ?? false
        );
      return { sent: found.some(({ output }) => output), isHeld };
    } finally {
      // Those who got nothing go on waiting.
      for (const reader of left) reader.end(null);
    }
  }
}

export class NodeUpdateFeeds {
  private readonly feeds = new Map<string, NodeUpdateFeed>();

  /** Undefined for a stream of another kind. */
  public find(
    synchronizer: BaseSynchronizer<SynchronizerInput>
  ): NodeUpdateFeed | undefined {
    if (!(synchronizer instanceof NodeUpdatesSynchronizer)) return undefined;
    const { workspaceId } = synchronizer.user;
    const { rootId } = synchronizer.input;
    const key = JSON.stringify([workspaceId, rootId]);
    const existing = this.feeds.get(key);
    if (existing) return existing;
    const feed = new NodeUpdateFeed(workspaceId, rootId, () => {
      if (this.feeds.get(key) === feed) this.feeds.delete(key);
    });
    this.feeds.set(key, feed);
    return feed;
  }

  public async publish({
    workspaceId,
    rootId,
  }: NodeCreatedEvent | NodeUpdatedEvent) {
    await this.feeds.get(JSON.stringify([workspaceId, rootId]))?.publish();
  }
}

export type { NodeUpdateFeed };
