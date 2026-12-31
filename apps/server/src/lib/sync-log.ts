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
const MAX_REPORTED_FAILURES = 10;
const SAFE_ID =
  /^[0-9a-hjkmnp-tv-z]{26}(?:ac|wc|us|sp|pg|ch|ct|nd|ms|db|rc|de|sk|fi)$/;
const safeId = (value: unknown): string | undefined =>
  typeof value === 'string' && SAFE_ID.test(value) ? value : undefined;
const INPUT_TYPES = new Set([
  'node.reactions',
  'node.interactions',
  'collaborations',
  'document.updates',
  'document.scoped.updates',
  'document.updates.text',
  'document.scoped.updates.text',
  'record.activity',
  'record.results',
  'node.tombstones',
  'node.archives',
  'node.updates',
  'users',
]);
export const safeSyncInputType = (value: unknown): string | undefined =>
  typeof value === 'string' && INPUT_TYPES.has(value) ? value : undefined;
const ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'SyntaxError',
  'RangeError',
  'ReferenceError',
]);
const safeErrorType = (error: unknown): string =>
  error instanceof Error && ERROR_TYPES.has(error.name)
    ? error.name
    : 'unknown';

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
  private failures = 0;
  private readonly totals = new Map<string, Totals>();

  private windowStart = Date.now();
  private windowItems = 0;
  private windowBytes = 0;

  constructor(context: SocketContext) {
    this.base = {
      socketId: safeId(context.id),
      accountId: safeId(context.accountId),
      deviceId: safeId(context.deviceId),
      clientType: ['web', 'desktop'].includes(context.client.type)
        ? context.client.type
        : 'unknown',
      clientPlatform: ['web', 'win32', 'darwin', 'linux'].includes(
        context.client.platform
      )
        ? context.client.platform
        : 'unknown',
      clientVersion:
        typeof context.client.version === 'string' &&
        (/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,32})?$/.test(
          context.client.version
        ) ||
          /^ci-[0-9a-f]{40}$/.test(context.client.version))
          ? context.client.version
          : undefined,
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
      {
        ...this.base,
        userId: safeId(userId),
        workspaceId: safeId(workspaceId),
        sharedRootCount,
      },
      'sync.user.attached'
    );
  }

  // Every request the server refuses or ignores used to return in silence.
  public dropped(reason: SyncDropReason, detail: DropDetail = {}) {
    const safeDetail = this.safeDetail(detail);
    const key = [
      reason,
      safeDetail.userId ?? '',
      safeDetail.inputType ?? '',
      safeDetail.rootId ?? '',
      safeDetail.documentId ?? '',
    ].join('|');

    if (this.reportedDrops.has(key)) {
      return;
    }

    if (this.reportedDrops.size >= MAX_REPORTED_DROPS) {
      return;
    }

    this.reportedDrops.add(key);
    logger.warn(
      { ...this.base, ...safeDetail, reason },
      'sync.request.dropped (first occurrence on this connection)'
    );
  }

  public failed(error: unknown, detail: DropDetail & { stage: string }) {
    if (this.failures++ >= MAX_REPORTED_FAILURES) return;
    logger.error(
      {
        ...this.base,
        ...this.safeDetail(detail),
        stage: [
          'parse-message',
          'handle-message',
          'watch-workspace',
          'scoped-document-fetch',
          'event',
          'reread',
        ].includes(detail.stage)
          ? detail.stage
          : 'unknown',
        errorType: safeErrorType(error),
      },
      'sync.failed'
    );
  }

  private safeDetail(detail: DropDetail): DropDetail {
    return {
      userId: safeId(detail.userId),
      workspaceId: safeId(detail.workspaceId),
      inputType: safeSyncInputType(detail.inputType),
      rootId: safeId(detail.rootId),
      documentId: safeId(detail.documentId),
    };
  }

  // Called for every batch the server puts on the wire. The per-batch line is
  // debug; what stays at info is the throttled roll-up below, which is what
  // makes a throughput figure readable without a line per batch.
  public sent(inputType: string, items: number, bytes: number) {
    inputType = safeSyncInputType(inputType) ?? 'unknown';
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
