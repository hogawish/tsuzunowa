import { isDeepStrictEqual } from 'node:util';

import { WebSocket } from 'ws';

import {
  getIdType,
  IdType,
  isChatScopedSync,
  Message,
  SynchronizerInput,
  SynchronizerInputMessage,
  SynchronizerOutputMessage,
  SyncNodeUpdatesInput,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { getDocumentSyncAccess } from '@colanode/server/lib/groups';
import { normalizeAddress } from '@colanode/server/lib/ip-restriction/addresses';
import { createLogger } from '@colanode/server/lib/logger';
import {
  safeSyncInputType,
  SyncDropReason,
  SyncLog,
} from '@colanode/server/lib/sync-log';
import {
  recordTraffic,
  usageEnabled,
} from '@colanode/server/lib/usage/collector';
import { websocketBytes } from '@colanode/server/lib/usage/traffic';
import { DocumentUpdateRouter } from '@colanode/server/services/document-update-router';
import { SocketSyncReaders } from '@colanode/server/services/socket-sync-readers';
import {
  findEnd,
  NodeUpdateFeeds,
  type NodeUpdateFeed,
} from '@colanode/server/services/node-update-feeds';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { CollaborationSynchronizer } from '@colanode/server/synchronizers/collaborations';
import {
  DocumentUpdateSynchronizer,
  type DocumentUpdateWindows,
} from '@colanode/server/synchronizers/document-updates';
import { NodeArchivesSynchronizer } from '@colanode/server/synchronizers/node-archives';
import { NodeInteractionSynchronizer } from '@colanode/server/synchronizers/node-interactions';
import { NodeReactionSynchronizer } from '@colanode/server/synchronizers/node-reactions';
import { NodeTombstoneSynchronizer } from '@colanode/server/synchronizers/node-tombstones';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';
import { RecordActivitySynchronizer } from '@colanode/server/synchronizers/record-activity';
import { RecordResultsSynchronizer } from '@colanode/server/synchronizers/record-results';
import { UserSynchronizer } from '@colanode/server/synchronizers/users';
import {
  AccountUpdatedEvent,
  CollaborationCreatedEvent,
  CollaborationUpdatedEvent,
  Event,
  UserCreatedEvent,
  UserUpdatedEvent,
  WorkspaceDeletedEvent,
  WorkspaceUpdatedEvent,
} from '@colanode/server/types/events';
import { SocketContext } from '@colanode/server/types/sockets';
import { ConnectedUser } from '@colanode/server/types/users';

type SocketUser = {
  user: ConnectedUser;
  rootIds: Set<string>;
  synchronizers: Map<string, PendingSynchronization>;
  /** By root, where its rows end that this connection was last sent. */
  ends: Map<string, string | undefined>;
};

type PendingSynchronization = {
  synchronizer: BaseSynchronizer<SynchronizerInput>;
  waitingForEvent: boolean;
  fetching?: boolean;
  wakeWindows?: DocumentUpdateWindows;
  // Null when there is no event, but the stream is to be read again.
  deferredEvent?: Event | null;
  rereadTimer?: NodeJS.Timeout;
  rereadDelay?: number;
  unsubscribe?: () => void;
  feed?: NodeUpdateFeed;
  // It has only asked, and nothing was looked up for it yet.
  isNew?: boolean;
  notifyCaughtUp?: boolean;
};

type BuiltSynchronizer =
  | { synchronizer: BaseSynchronizer<SynchronizerInput>; reason?: undefined }
  | { synchronizer?: undefined; reason: SyncDropReason };

type ReceivedTraffic = {
  bytes: number;
  workspaceId?: string;
  spaceId?: string;
};

const syncSpace = (access: boolean | string): string | undefined =>
  typeof access === 'string' ? access : undefined;

const isRevision = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9]{1,19}$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;

const firstRereadDelay = 5;
const longestRereadDelay = 2000;

const logger = createLogger('server:service:socket-connection');

export class SocketConnection {
  private readonly context: SocketContext;
  private readonly socket: WebSocket;

  private readonly users: Map<string, SocketUser> = new Map();
  private readonly watchedWorkspaces = new Map<string, string>();
  private readonly syncLog: SyncLog;
  private readonly syncReaders: SocketSyncReaders;
  private readonly pendingUsers: Map<string, Promise<SocketUser | null>> =
    new Map();
  private closed = false;

  constructor(
    context: SocketContext,
    socket: WebSocket,
    onClose: () => void,
    private readonly documentUpdates = new DocumentUpdateRouter(),
    private readonly nodeUpdates = new NodeUpdateFeeds(),
    syncReaders?: SocketSyncReaders
  ) {
    // The connection itself is reported by SyncLog at info. The debug line
    // that stood here carried the whole context, the client IP included.
    this.context = context;
    this.socket = socket;
    this.syncReaders =
      syncReaders ??
      new SocketSyncReaders((workspaceId) =>
        this.connectedUserIds(workspaceId)
      );
    this.syncLog = new SyncLog(context);

    this.socket.on('message', (data) => {
      let message: Message;
      try {
        message = JSON.parse(data.toString()) as Message;
        if (
          !message ||
          typeof message !== 'object' ||
          Array.isArray(message) ||
          typeof message.type !== 'string'
        ) {
          this.syncLog.dropped('invalid-input');
          return;
        }
      } catch (error) {
        // This used to throw inside the ws listener, where nothing caught it.
        this.syncLog.failed(error, { stage: 'parse-message' });
        return;
      }

      const traffic = usageEnabled()
        ? { bytes: websocketBytes(data) }
        : undefined;
      // handleMessage is async; without this catch a rejection left no trace.
      this.handleMessage(message, traffic).catch((error) => {
        this.syncLog.failed(error, {
          stage: 'handle-message',
          inputType: message.type,
        });
      });
    });

    this.socket.on('close', () => {
      this.syncLog.closed();
      this.releaseSubscriptions();
      onClose();
    });
  }

  public getDeviceId() {
    return this.context.deviceId;
  }

  public connectedUserIds(workspaceId: string) {
    if (this.closed) return [];
    const ids: string[] = [];
    for (const { user } of this.users.values()) {
      if (user.workspaceId === workspaceId) ids.push(user.userId);
    }
    return ids;
  }

  public getAddress() {
    return normalizeAddress(this.context.client.ip);
  }

  public getAccountId() {
    return this.context.accountId;
  }

  public logEventFailure(error: unknown) {
    this.syncLog.failed(error, { stage: 'event' });
  }

  public sendMessage(
    message: Message,
    workspaceId?: string,
    spaceId?: string
  ): number {
    if (this.closed) return 0;
    const payload = JSON.stringify(message);
    const bytes = Buffer.byteLength(payload);
    if (!usageEnabled()) {
      this.socket.send(payload);
      return bytes;
    }
    this.socket.send(payload, (error) => {
      if (!error) recordTraffic('tx', bytes, workspaceId, spaceId);
    });
    return bytes;
  }

  // Every synchronizer batch leaves through here, so the per-connection
  // counters see the whole of what a user was actually sent.
  private sendSyncOutput(
    output: SynchronizerOutputMessage<SynchronizerInput>,
    inputType: string,
    workspaceId: string,
    spaceId?: string
  ) {
    const bytes = this.sendMessage(output, workspaceId, spaceId);
    if (bytes > 0) {
      this.syncLog.sent(inputType, output.items.length, bytes);
    }
  }

  public close(code?: number) {
    this.releaseSubscriptions();
    this.socket.close(code);
  }

  private releaseSubscriptions() {
    this.closed = true;
    for (const user of this.users.values()) {
      for (const id of user.synchronizers.keys()) this.removePending(user, id);
    }
    this.users.clear();
  }

  private async handleMessage(message: Message, traffic?: ReceivedTraffic) {
    if (this.closed) return;
    // Identifiers only. This line used to carry the whole message, which for
    // an inbound mutation is node content, and the whole context with its IP;
    // debug has to stay safe to switch on in production.
    logger.debug(
      {
        socketId: this.context.id,
        deviceId: this.context.deviceId,
        messageType: [
          'synchronizer.input',
          'synchronizer.cancel',
          'workspace.watch',
        ].includes(message.type)
          ? message.type
          : 'invalid',
        inputType:
          message.type === 'synchronizer.input' &&
          message.input &&
          typeof message.input === 'object' &&
          'type' in message.input
            ? safeSyncInputType(message.input.type)
            : undefined,
      },
      'sync.message.received'
    );

    try {
      if (message.type === 'synchronizer.input') {
        if (
          !message.input ||
          typeof message.input !== 'object' ||
          Array.isArray(message.input) ||
          typeof message.input.type !== 'string'
        ) {
          this.syncLog.dropped('invalid-input');
          return;
        }
        await this.handleSynchronizerInput(message, traffic);
      } else if (message.type === 'synchronizer.cancel') {
        const user = await this.getOrCreateUser(message.userId);
        if (traffic) traffic.workspaceId = user?.user.workspaceId;
        const input = user?.synchronizers.get(message.id)?.synchronizer.input;
        if (user && input?.type === 'document.scoped.updates') {
          this.removePending(user, message.id);
        }
      } else if (
        message.type === 'workspace.watch' &&
        typeof message.userId === 'string' &&
        /^[A-Za-z0-9_-]{1,30}$/.test(message.userId)
      ) {
        const workspaceId = await this.watchWorkspace(message.userId).catch(
          (error) => {
            this.syncLog.failed(error, { stage: 'watch-workspace' });
            return undefined;
          }
        );
        if (traffic) traffic.workspaceId = workspaceId;
      }
    } finally {
      if (traffic)
        recordTraffic(
          'rx',
          traffic.bytes,
          traffic.workspaceId,
          traffic.spaceId
        );
    }
  }

  public async handleEvent(event: Event) {
    if (this.closed) return;
    if (event.type === 'document.update.created') {
      await this.documentUpdates.publish(event);
      return;
    }
    if (event.type === 'node.created' || event.type === 'node.updated') {
      await this.nodeUpdates.publish(event);
      return;
    }
    if (event.type === 'account.updated') {
      this.handleAccountUpdatedEvent(event);
    } else if (event.type === 'workspace.updated') {
      await this.handleWorkspaceUpdatedEvent(event);
    } else if (event.type === 'workspace.deleted') {
      this.handleWorkspaceDeletedEvent(event);
    } else if (event.type === 'collaboration.created') {
      this.handleCollaborationCreatedEvent(event);
    } else if (event.type === 'collaboration.updated') {
      await this.handleCollaborationUpdatedEvent(event);
      if (
        this.watchedWorkspaces.get(event.workspaceId) ===
          event.collaboratorId &&
        (await this.canNotifyWorkspaceWatcher(event.workspaceId))
      ) {
        this.sendMessage(
          { type: 'workspace.updated', workspaceId: event.workspaceId },
          event.workspaceId
        );
      }
    } else if (event.type === 'user.created') {
      this.handleUserCreatedEvent(event);
    } else if (event.type === 'user.updated') {
      this.handleUserUpdatedEvent(event);
    }

    for (const user of this.users.values()) {
      for (const pending of [...user.synchronizers.values()]) {
        if (pending.unsubscribe || !pending.synchronizer.acceptsEvent(event))
          continue;
        await this.wakePending(user, pending, event);
      }
    }
  }

  private async fetchPendingFromEvent(
    user: SocketUser,
    pending: PendingSynchronization,
    event: Event | null
  ) {
    const { synchronizer } = pending;
    const ownsRequest = () =>
      user.synchronizers.get(synchronizer.id) === pending;
    if (!pending.waitingForEvent || !ownsRequest()) return;
    const readAccess = await this.getSynchronizerAccess(user, synchronizer);
    if (!ownsRequest()) return;
    if (!readAccess) {
      this.removePending(user, synchronizer.id);
      return;
    }
    const output = event
      ? await synchronizer.fetchDataFromEvent(event)
      : await synchronizer.fetchData();
    if (!ownsRequest()) return;
    if (!output) {
      this.rereadIfHeld(user, pending);
      return;
    }
    const access = await this.getSynchronizerAccess(user, synchronizer);
    if (!ownsRequest()) return;
    this.removePending(user, synchronizer.id);
    if (access)
      this.sendSyncOutput(
        output,
        synchronizer.input.type,
        user.user.workspaceId,
        syncSpace(access)
      );
  }

  private async wakePending(
    user: SocketUser,
    pending: PendingSynchronization,
    event: Event | null
  ) {
    pending.deferredEvent = event;
    if (!pending.waitingForEvent || pending.fetching) return;
    pending.fetching = true;
    try {
      while (
        pending.deferredEvent !== undefined &&
        user.synchronizers.get(pending.synchronizer.id) === pending
      ) {
        const next = pending.deferredEvent;
        pending.deferredEvent = undefined;
        await this.fetchPendingFromEvent(user, pending, next);
      }
    } finally {
      pending.fetching = false;
    }
  }

  // The change that the stream waits for can end without an event.
  private rereadIfHeld(user: SocketUser, pending: PendingSynchronization) {
    clearTimeout(pending.rereadTimer);
    if (!pending.synchronizer.isHeld) {
      pending.rereadDelay = undefined;
      return;
    }
    if (pending.feed) {
      pending.feed.wakeWhenReleased();
      return;
    }
    const delay = pending.rereadDelay ?? firstRereadDelay;
    pending.rereadDelay = Math.min(delay * 2, longestRereadDelay);
    pending.rereadTimer = setTimeout(() => {
      this.wakePending(user, pending, null).catch((error) => {
        this.syncLog.failed(error, { stage: 'reread' });
        this.rereadIfHeld(user, pending);
      });
    }, delay);
    pending.rereadTimer.unref();
  }

  private setPending(user: SocketUser, pending: PendingSynchronization) {
    const { synchronizer } = pending;
    this.removePending(user, synchronizer.id);
    user.synchronizers.set(synchronizer.id, pending);
    pending.feed = this.nodeUpdates.find(synchronizer);
    if (pending.feed) {
      this.joinFeed(user, pending, pending.feed);
      return;
    }
    pending.unsubscribe = this.documentUpdates.subscribe(
      user.user.workspaceId,
      synchronizer.input,
      (event, windows) => this.wakeRouted(user, pending, event, windows)
    );
  }

  /** Lets a round of the feed read and send for this stream. */
  private joinFeed(
    user: SocketUser,
    pending: PendingSynchronization,
    feed: NodeUpdateFeed
  ) {
    const synchronizer = pending.synchronizer as NodeUpdatesSynchronizer;
    const reader = {
      synchronizer,
      begin: () => {
        if (!pending.waitingForEvent || pending.fetching) {
          pending.deferredEvent = null;
          return false;
        }
        pending.fetching = true;
        return true;
      },
      wantsAnswer: () => pending.notifyCaughtUp === true,
      isNew: () => pending.isNew === true,
      end: (
        output: SynchronizerOutputMessage<SynchronizerInput> | null,
        access?: boolean | string
      ) => {
        pending.fetching = false;
        // Another request took its place, or the connection is closed.
        if (user.synchronizers.get(synchronizer.id) !== pending) return;
        try {
          this.endRound(user, pending, output, access);
        } catch (error) {
          this.logEventFailure(error);
        }
      },
    };
    feed.add(reader);
    pending.unsubscribe = () => feed.remove(reader);
  }

  /** Tells whether the stream has everything once it applied this. */
  private noteEnd(
    user: SocketUser,
    input: SynchronizerInput,
    output: SynchronizerOutputMessage<SynchronizerInput>
  ) {
    if (input.type !== 'node.updates') return false;
    const end = findEnd(
      output as SynchronizerOutputMessage<SyncNodeUpdatesInput>
    );
    user.ends.set(input.rootId, end);
    return end !== undefined;
  }

  private endRound(
    user: SocketUser,
    pending: PendingSynchronization,
    output: SynchronizerOutputMessage<SynchronizerInput> | null,
    access?: boolean | string
  ) {
    const { synchronizer } = pending;
    const { type } = synchronizer.input;
    if (access !== undefined) {
      const answer =
        output ?? (pending.notifyCaughtUp && synchronizer.caughtUp());
      if (!access && pending.isNew)
        this.syncLog.dropped('no-access', {
          userId: user.user.userId,
          workspaceId: user.user.workspaceId,
          inputType: type,
          rootId:
            'rootId' in synchronizer.input
              ? synchronizer.input.rootId
              : undefined,
        });
      if (output || !access) this.removePending(user, synchronizer.id);
      if (output && access) this.noteEnd(user, synchronizer.input, output);
      pending.isNew = false;
      pending.notifyCaughtUp = false;
      if (answer && access)
        this.sendSyncOutput(
          answer,
          type,
          user.user.workspaceId,
          syncSpace(access)
        );
      if (output || !access) return;
    }
    if (pending.deferredEvent !== undefined)
      this.wakePending(user, pending, pending.deferredEvent).catch((error) =>
        this.logEventFailure(error)
      );
  }

  private async wakeRouted(
    user: SocketUser,
    pending: PendingSynchronization,
    event: Event | null,
    windows: DocumentUpdateWindows
  ) {
    if (pending.synchronizer.input.type !== 'document.scoped.updates') {
      await this.wakePending(user, pending, event);
    } else if (pending.fetching) {
      // What others have read already can be older than an event that waits.
      pending.wakeWindows = event ? windows : new Map();
    } else {
      await this.fetchScopedDocument(user, pending, windows);
    }
  }

  /**
   * Makes up for events that did not arrive, as far as they are about what
   * this account may see. Nothing is assumed about what they were.
   */
  public async rereadAccess(): Promise<void> {
    await Promise.allSettled(this.pendingUsers.values());
    if (this.closed) return;
    for (const user of [...this.users.values()]) {
      const { userId, workspaceId } = user.user;
      if ((await this.findWatchableWorkspace(userId)) !== workspaceId) {
        for (const id of user.synchronizers.keys())
          this.removePending(user, id);
        this.users.delete(userId);
        continue;
      }
      const rootIds = await this.fetchRootIds(userId);
      // An event can say the same meanwhile. It is as new as this, or newer.
      for (const nodeId of [...user.rootIds])
        if (!rootIds.has(nodeId))
          await this.handleCollaborationUpdatedEvent({
            type: 'collaboration.updated',
            collaboratorId: userId,
            nodeId,
            workspaceId,
          });
      for (const nodeId of rootIds) user.rootIds.add(nodeId);
    }
    if (this.closed) return;

    this.sendMessage({
      type: 'account.updated',
      accountId: this.context.accountId,
    });
    for (const workspaceId of new Set([
      ...[...this.users.values()].map(({ user }) => user.workspaceId),
      ...this.watchedWorkspaces.keys(),
    ]))
      await this.handleWorkspaceUpdatedEvent({
        type: 'workspace.updated',
        workspaceId,
      });
    await this.reread(true, new Map());
  }

  /** The same for the content. Readers of one document share `windows`. */
  public async rereadContent(windows: DocumentUpdateWindows): Promise<void> {
    await this.reread(false, windows);
  }

  private async reread(access: boolean, windows: DocumentUpdateWindows) {
    for (const user of [...this.users.values()])
      for (const pending of [...user.synchronizers.values()]) {
        const { type } = pending.synchronizer.input;
        if ((type === 'users' || type === 'collaborations') === access)
          await this.wakeRouted(user, pending, null, windows);
      }
  }

  private removePending(user: SocketUser, id: string) {
    const pending = user.synchronizers.get(id);
    pending?.unsubscribe?.();
    clearTimeout(pending?.rereadTimer);
    user.synchronizers.delete(id);
  }

  private async handleSynchronizerInput(
    message: SynchronizerInputMessage,
    traffic?: ReceivedTraffic
  ) {
    const inputType = message.input.type;
    if (
      isChatScopedSync(message.input) &&
      (message.chatEnabled ?? true) !== config.chat.enabled
    ) {
      this.syncLog.dropped('chat-disabled', {
        userId: message.userId,
        inputType,
      });
      return;
    }
    const user = await this.getOrCreateUser(message.userId);
    if (this.closed) {
      return;
    }
    if (user === null) {
      this.syncLog.dropped('user-not-found', {
        userId: message.userId,
        inputType,
      });
      return;
    }
    if (traffic) traffic.workspaceId = user.user.workspaceId;
    this.syncLog.userAttached(
      user.user.userId,
      user.user.workspaceId,
      user.rootIds.size
    );

    const built = this.buildSynchronizer(message, user);
    if (built.synchronizer === undefined) {
      this.syncLog.dropped(built.reason, {
        userId: user.user.userId,
        workspaceId: user.user.workspaceId,
        inputType,
        rootId: 'rootId' in message.input ? message.input.rootId : undefined,
      });
      return;
    }
    const synchronizer = built.synchronizer;

    const previous = user.synchronizers.get(synchronizer.id);
    if (
      previous &&
      (previous.fetching || !previous.waitingForEvent) &&
      previous.synchronizer.cursor === synchronizer.cursor &&
      isDeepStrictEqual(previous.synchronizer.input, synchronizer.input)
    ) {
      return;
    }

    // Install the request before authorization or fetch yields. Older requests
    // and event callbacks must never reply for the same stream afterward.
    const pending: PendingSynchronization = {
      synchronizer,
      waitingForEvent: false,
    };
    const input = synchronizer.input;
    if (input.type === 'document.scoped.updates') {
      this.setPending(user, pending);
      await this.fetchScopedDocument(user, pending, undefined, traffic);
      return;
    }
    this.setPending(user, pending);
    // One that is still behind reads at once, or it would only fall back more.
    if (
      input.type === 'node.updates' &&
      pending.feed?.isBusy &&
      user.ends.get(input.rootId) === synchronizer.cursor
    ) {
      pending.waitingForEvent = true;
      pending.isNew = true;
      pending.notifyCaughtUp = message.notifyCaughtUp === true;
      if (traffic && getIdType(input.rootId) === IdType.Space)
        traffic.spaceId = input.rootId;
      await pending.feed.wake();
      return;
    }
    try {
      const access = await this.getSynchronizerAccess(user, synchronizer);
      if (traffic) traffic.spaceId = syncSpace(access);
      if (!access) {
        this.syncLog.dropped('no-access', {
          userId: user.user.userId,
          workspaceId: user.user.workspaceId,
          inputType,
          rootId: 'rootId' in input ? input.rootId : undefined,
        });
        return;
      }
      if (user.synchronizers.get(synchronizer.id) !== pending) {
        return;
      }
      const output = await synchronizer.fetchData();
      if (user.synchronizers.get(synchronizer.id) !== pending) return;
      if (output === null) {
        pending.waitingForEvent = true;
        this.rereadIfHeld(user, pending);
        if (pending.deferredEvent !== undefined)
          await this.wakePending(user, pending, pending.deferredEvent);
        if (
          (input.type === 'node.updates' || input.type === 'node.archives') &&
          message.notifyCaughtUp === true &&
          user.synchronizers.get(synchronizer.id) === pending
        ) {
          const access = await this.getSynchronizerAccess(user, synchronizer);
          if (access && user.synchronizers.get(synchronizer.id) === pending) {
            this.sendSyncOutput(
              synchronizer.caughtUp(),
              inputType,
              user.user.workspaceId,
              syncSpace(access)
            );
          }
        }
        return;
      }

      const sendAccess = await this.getSynchronizerAccess(user, synchronizer);
      if (sendAccess && user.synchronizers.get(synchronizer.id) === pending) {
        if (this.noteEnd(user, input, output)) pending.feed?.readAlone();
        this.sendSyncOutput(
          output,
          inputType,
          user.user.workspaceId,
          syncSpace(sendAccess)
        );
      }
    } finally {
      if (
        !pending.waitingForEvent &&
        user.synchronizers.get(synchronizer.id) === pending
      ) {
        this.removePending(user, synchronizer.id);
      }
    }
  }

  private async fetchScopedDocument(
    user: SocketUser,
    pending: PendingSynchronization,
    eventWindows?: DocumentUpdateWindows,
    traffic?: ReceivedTraffic
  ) {
    const { synchronizer } = pending;
    if (!(synchronizer instanceof DocumentUpdateSynchronizer)) return;
    const ownsRequest = () =>
      user.synchronizers.get(synchronizer.id) === pending;
    if (pending.fetching || !ownsRequest()) return;

    pending.fetching = true;
    pending.waitingForEvent = false;
    try {
      do {
        pending.wakeWindows = undefined;
        if (!ownsRequest()) return;
        const access = await this.getSynchronizerAccess(user, synchronizer);
        if (traffic) traffic.spaceId = syncSpace(access);
        if (!access) {
          this.syncLog.dropped('no-access', {
            userId: user.user.userId,
            workspaceId: user.user.workspaceId,
            inputType: synchronizer.input.type,
            documentId:
              'documentId' in synchronizer.input
                ? synchronizer.input.documentId
                : undefined,
          });
          return;
        }
        const output = await synchronizer.fetchData(eventWindows);
        if (!ownsRequest()) return;
        if (output) {
          const sendAccess = await this.getSynchronizerAccess(
            user,
            synchronizer
          );
          if (sendAccess && ownsRequest()) {
            this.sendSyncOutput(
              output,
              synchronizer.input.type,
              user.user.workspaceId,
              syncSpace(sendAccess)
            );
          }
          return;
        }
        eventWindows = pending.wakeWindows;
      } while (eventWindows);
      pending.waitingForEvent = true;
    } catch (error) {
      this.syncLog.failed(error, {
        stage: 'scoped-document-fetch',
        userId: user.user.userId,
        workspaceId: user.user.workspaceId,
        inputType: synchronizer.input.type,
      });
    } finally {
      pending.fetching = false;
      if (ownsRequest() && !pending.waitingForEvent) {
        this.removePending(user, synchronizer.id);
      }
    }
  }

  private async getSynchronizerAccess(
    user: SocketUser,
    synchronizer: BaseSynchronizer<SynchronizerInput>
  ) {
    const input = synchronizer.input;
    if (input.type === 'document.scoped.updates') {
      return getDocumentSyncAccess(
        user.user.workspaceId,
        user.user.userId,
        input.rootId,
        input.documentId
      );
    }
    return this.syncReaders.getAccess(
      user.user.workspaceId,
      user.user.userId,
      'rootId' in input && typeof input.rootId === 'string'
        ? input.rootId
        : null
    );
  }

  private buildSynchronizer(
    message: SynchronizerInputMessage,
    user: SocketUser
  ): BuiltSynchronizer {
    const cursor = message.cursor;
    const built = (synchronizer: BaseSynchronizer<SynchronizerInput>) => ({
      synchronizer,
    });

    if (
      (message.input.type === 'record.activity' ||
        message.input.type === 'record.results' ||
        message.input.type === 'document.scoped.updates') &&
      !isRevision(cursor)
    )
      return { reason: 'invalid-input' };

    if (
      message.input.type === 'node.updates' &&
      (!isRevision(cursor) ||
        (message.input.filesAfter !== undefined &&
          !isRevision(message.input.filesAfter)))
    )
      return { reason: 'invalid-input' };

    if (message.input.type === 'users') {
      return built(
        new UserSynchronizer(message.id, user.user, message.input, cursor)
      );
    } else if (message.input.type === 'collaborations') {
      return built(
        new CollaborationSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'node.updates') {
      if (!user.rootIds.has(message.input.rootId)) {
        return { reason: 'root-not-shared' };
      }

      return built(
        new NodeUpdatesSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'node.reactions') {
      return built(
        new NodeReactionSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'node.interactions') {
      return built(
        new NodeInteractionSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'node.tombstones') {
      if (!user.rootIds.has(message.input.rootId)) {
        return { reason: 'root-not-shared' };
      }

      return built(
        new NodeTombstoneSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'node.archives') {
      if (!user.rootIds.has(message.input.rootId)) {
        return { reason: 'root-not-shared' };
      }

      return built(
        new NodeArchivesSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'record.activity') {
      if (!user.rootIds.has(message.input.rootId))
        return { reason: 'root-not-shared' };
      return built(
        new RecordActivitySynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'record.results') {
      if (!user.rootIds.has(message.input.rootId))
        return { reason: 'root-not-shared' };
      return built(
        new RecordResultsSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'document.scoped.updates') {
      if (
        typeof message.input.documentId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,30}$/.test(message.input.documentId)
      )
        return { reason: 'invalid-input' };
      return built(
        new DocumentUpdateSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    } else if (message.input.type === 'document.updates') {
      if (!user.rootIds.has(message.input.rootId))
        return { reason: 'root-not-shared' };
      return built(
        new DocumentUpdateSynchronizer(
          message.id,
          user.user,
          message.input,
          cursor
        )
      );
    }

    return { reason: 'unknown-input' };
  }

  private async getOrCreateUser(userId: string): Promise<SocketUser | null> {
    const existingUser = this.users.get(userId);
    if (existingUser) {
      return existingUser;
    }

    const pendingUser = this.pendingUsers.get(userId);
    if (pendingUser) {
      return pendingUser;
    }

    const userPromise = this.fetchAndCreateUser(userId);
    this.pendingUsers.set(userId, userPromise);

    try {
      const user = await userPromise;
      return user;
    } finally {
      this.pendingUsers.delete(userId);
    }
  }

  private async fetchAndCreateUser(userId: string): Promise<SocketUser | null> {
    const user = await database
      .selectFrom('users')
      .where('id', '=', userId)
      .where('status', '=', UserStatus.Active)
      .where('role', '!=', 'none')
      .selectAll()
      .executeTakeFirst();

    if (
      !user ||
      user.status !== UserStatus.Active ||
      user.account_id !== this.context.accountId
    ) {
      return null;
    }

    const rootIds = await this.fetchRootIds(userId);

    if (this.closed) return null;
    const addedSocketUser = this.users.get(userId);
    if (addedSocketUser) {
      return addedSocketUser;
    }

    // Create and store the new SocketUser
    const connectedUser: ConnectedUser = {
      userId: user.id,
      workspaceId: user.workspace_id,
      accountId: this.context.accountId,
      deviceId: this.context.deviceId,
    };

    const socketUser: SocketUser = {
      user: connectedUser,
      rootIds,
      synchronizers: new Map(),
      ends: new Map(),
    };

    this.users.set(userId, socketUser);
    return socketUser;
  }

  private async fetchRootIds(userId: string): Promise<Set<string>> {
    const collaborations = await database
      .selectFrom('collaborations')
      .select('node_id')
      .where('collaborator_id', '=', userId)
      .where('deleted_at', 'is', null)
      .execute();
    return new Set(collaborations.map(({ node_id }) => node_id));
  }

  private handleAccountUpdatedEvent(event: AccountUpdatedEvent) {
    if (event.accountId !== this.context.accountId) {
      return;
    }

    this.sendMessage({
      type: 'account.updated',
      accountId: this.context.accountId,
    });
  }

  private async handleWorkspaceUpdatedEvent(event: WorkspaceUpdatedEvent) {
    const socketUsers = Array.from(this.users.values()).filter(
      (user) => user.user.workspaceId === event.workspaceId
    );

    if (
      socketUsers.length === 0 &&
      !(await this.canNotifyWorkspaceWatcher(event.workspaceId))
    ) {
      return;
    }

    this.sendMessage(
      { type: 'workspace.updated', workspaceId: event.workspaceId },
      event.workspaceId
    );
  }

  private handleWorkspaceDeletedEvent(event: WorkspaceDeletedEvent) {
    const socketUsers = Array.from(this.users.values()).filter(
      (user) => user.user.workspaceId === event.workspaceId
    );

    const watched = this.watchedWorkspaces.delete(event.workspaceId);
    if (socketUsers.length === 0 && !watched) {
      return;
    }

    for (const user of socketUsers) {
      for (const id of user.synchronizers.keys()) this.removePending(user, id);
      this.users.delete(user.user.userId);
    }
    this.sendMessage(
      { type: 'workspace.deleted', accountId: this.context.accountId },
      event.workspaceId
    );
  }

  private async findWatchableWorkspace(
    userId: string
  ): Promise<string | undefined> {
    const member = await database
      .selectFrom('users')
      .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
      .select('users.workspace_id')
      .where('users.id', '=', userId)
      .where('users.account_id', '=', this.context.accountId)
      .where('users.status', '=', UserStatus.Active)
      .where('users.role', '!=', 'none')
      .where('workspaces.status', '=', WorkspaceStatus.Active)
      .executeTakeFirst();
    return member?.workspace_id;
  }

  private async watchWorkspace(userId: string): Promise<string | undefined> {
    const workspaceId = await this.findWatchableWorkspace(userId);
    if (workspaceId) this.watchedWorkspaces.set(workspaceId, userId);
    return workspaceId;
  }

  private async canNotifyWorkspaceWatcher(
    workspaceId: string
  ): Promise<boolean> {
    const userId = this.watchedWorkspaces.get(workspaceId);
    return (
      !!userId && (await this.findWatchableWorkspace(userId)) === workspaceId
    );
  }

  private handleCollaborationCreatedEvent(event: CollaborationCreatedEvent) {
    const user = this.users.get(event.collaboratorId);
    if (!user) {
      return;
    }

    user.rootIds.add(event.nodeId);
  }

  private async handleCollaborationUpdatedEvent(
    event: CollaborationUpdatedEvent
  ) {
    const user = this.users.get(event.collaboratorId);
    if (!user) {
      return;
    }

    const collaboration = await database
      .selectFrom('collaborations')
      .selectAll()
      .where('collaborator_id', '=', event.collaboratorId)
      .where('node_id', '=', event.nodeId)
      .executeTakeFirst();

    if (!collaboration || collaboration.deleted_at) {
      user.rootIds.delete(event.nodeId);
      for (const { synchronizer } of user.synchronizers.values()) {
        if (
          'rootId' in synchronizer.input &&
          synchronizer.input.rootId === event.nodeId
        )
          this.removePending(user, synchronizer.id);
      }
    } else {
      user.rootIds.add(event.nodeId);
    }
  }

  private handleUserCreatedEvent(event: UserCreatedEvent) {
    if (event.accountId !== this.context.accountId) {
      return;
    }

    this.sendMessage(
      {
        type: 'user.created',
        accountId: event.accountId,
        workspaceId: event.workspaceId,
        userId: event.userId,
      },
      event.workspaceId
    );
  }

  private handleUserUpdatedEvent(event: UserUpdatedEvent) {
    if (event.accountId !== this.context.accountId) {
      return;
    }

    this.sendMessage(
      {
        type: 'user.updated',
        accountId: event.accountId,
        userId: event.userId,
      },
      event.workspaceId
    );
  }
}
