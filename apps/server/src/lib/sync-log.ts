import { createLogger } from '@colanode/server/lib/logger';
import { SocketContext } from '@colanode/server/types/sockets';

const logger = createLogger('server:sync');

// A connection that is actively streaming reports at most this often. Idle
// connections report nothing until they close.
const PROGRESS_INTERVAL_MS = 30_000;

// A client that keeps retrying a request we refuse must not fill the log.
// Each distinct reason is reported once per connection, and the set of
// distinct reasons a single connection can report is bounded.
const MAX_REPORTED_DROPS = 50;

export type SyncDropReason =
  | 'chat-disabled'
  | 'invalid-input'
  | 'no-access'
  | 'root-not-shared'
  | 'unknown-input'
  | 'user-not-found';

type DropDetail = {
  userId?: string;
  workspaceId?: string;
  inputType?: string;
  rootId?: string;
  documentId?: string;
};

type Totals = {
  items: number;
  bytes: number;
};

// Everything here is an internal identifier or a counter. No node content,
// no titles, no names, no e-mail addresses, and no client IP.
export class SyncLog {
  private readonly base: Record<string, unknown>;
  private readonly users = new Set<string>();
  private readonly reportedDrops = new Set<string>();
  private readonly totals = new Map<string, Totals>();

  private windowStart = Date.now();
  private windowItems = 0;
  private windowBytes = 0;

  constructor(context: SocketContext) {
    this.base = {
      socketId: context.id,
      accountId: context.accountId,
      deviceId: context.deviceId,
      clientType: context.client.type,
      clientPlatform: context.client.platform,
      clientVersion: context.client.version,
    };

    logger.info(this.base, 'sync.connection.opened');
  }

  // One line the first time a device speaks for a given user, so a report of
  // "I opened it and nothing came" can be traced from a person to a socket.
  public userAttached(
    userId: string,
    workspaceId: string,
    sharedRootCount: number
  ) {
    if (this.users.has(userId)) {
      return;
    }

    this.users.add(userId);
    logger.info(
      { ...this.base, userId, workspaceId, sharedRootCount },
      'sync.user.attached'
    );
  }

  // Every request the server refuses or ignores used to return in silence.
  public dropped(reason: SyncDropReason, detail: DropDetail = {}) {
    const key = [
      reason,
      detail.userId ?? '',
      detail.inputType ?? '',
      detail.rootId ?? '',
      detail.documentId ?? '',
    ].join('|');

    if (this.reportedDrops.has(key)) {
      return;
    }

    if (this.reportedDrops.size >= MAX_REPORTED_DROPS) {
      return;
    }

    this.reportedDrops.add(key);
    logger.warn(
      { ...this.base, ...detail, reason },
      'sync.request.dropped (first occurrence on this connection)'
    );
  }

  public failed(error: unknown, detail: DropDetail & { stage: string }) {
    logger.error({ ...this.base, ...detail, err: error }, 'sync.failed');
  }

  // Called for every batch the server puts on the wire. The per-batch line is
  // debug; what stays at info is the throttled roll-up below, which is what
  // makes a throughput figure readable without a line per batch.
  public sent(inputType: string, items: number, bytes: number) {
    logger.debug({ ...this.base, inputType, items, bytes }, 'sync.batch.sent');

    const totals = this.totals.get(inputType) ?? { items: 0, bytes: 0 };
    totals.items += items;
    totals.bytes += bytes;
    this.totals.set(inputType, totals);

    this.windowItems += items;
    this.windowBytes += bytes;

    if (Date.now() - this.windowStart >= PROGRESS_INTERVAL_MS) {
      this.flush('sync.progress');
    }
  }

  public closed() {
    this.flush('sync.connection.closed', true);
  }

  private flush(message: string, always = false) {
    const elapsedMs = Math.max(1, Date.now() - this.windowStart);
    if (!always && this.windowItems === 0 && this.windowBytes === 0) {
      return;
    }

    logger.info(
      {
        ...this.base,
        userIds: [...this.users],
        elapsedMs,
        items: this.windowItems,
        bytes: this.windowBytes,
        bytesPerSecond: Math.round((this.windowBytes * 1000) / elapsedMs),
        byInput: Object.fromEntries(this.totals),
      },
      message
    );

    this.windowStart = Date.now();
    this.windowItems = 0;
    this.windowBytes = 0;
  }
}
