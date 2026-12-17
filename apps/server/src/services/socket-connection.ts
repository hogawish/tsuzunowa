import { isDeepStrictEqual } from 'node:util';

import { WebSocket } from 'ws';

import {
  isChatScopedSync,
  Message,
  SynchronizerInput,
  SynchronizerInputMessage,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import {
  getDocumentSyncAccess,
  getRootSyncAccess,
} from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import {
  recordTraffic,
  usageEnabled,
} from '@colanode/server/lib/usage/collector';
import { websocketBytes } from '@colanode/server/lib/usage/traffic';
import { DocumentUpdateRouter } from '@colanode/server/services/document-update-router';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { CollaborationSynchronizer } from '@colanode/server/synchronizers/collaborations';
import {
  DocumentUpdateSynchronizer,
  type DocumentUpdateWindows,
} from '@colanode/server/synchronizers/document-updates';
import { NodeInteractionSynchronizer } from '@colanode/server/synchronizers/node-interactions';
import { NodeReactionSynchronizer } from '@colanode/server/synchronizers/node-reactions';
import { NodeTombstoneSynchronizer } from '@colanode/server/synchronizers/node-tombstones';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';
import { RecordActivitySynchronizer } from '@colanode/server/synchronizers/record-activity';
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
};

type PendingSynchronization = {
  synchronizer: BaseSynchronizer<SynchronizerInput>;
  waitingForEvent: boolean;
  fetching?: boolean;
  wakeWindows?: DocumentUpdateWindows;
  deferredEvent?: Event;
  unsubscribe?: () => void;
};

type ReceivedTraffic = {
  bytes: number;
  workspaceId?: string;
  spaceId?: string;
};

const syncSpace = (access: boolean | string): string | undefined =>
  typeof access === 'string' ? access : undefined;

const logger = createLogger('server:service:socket-connection');

export class SocketConnection {
  private readonly context: SocketContext;
  private readonly socket: WebSocket;

  private readonly users: Map<string, SocketUser> = new Map();
  private readonly watchedWorkspaces = new Map<string, string>();
  private readonly pendingUsers: Map<string, Promise<SocketUser | null>> =
    new Map();
  private closed = false;

  constructor(
    context: SocketContext,
    socket: WebSocket,
    onClose: () => void,
    private readonly documentUpdates = new DocumentUpdateRouter()
  ) {
    logger.debug(context, 'New socket connection');

    this.context = context;
    this.socket = socket;

    this.socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as Message;
      const traffic = usageEnabled()
        ? { bytes: websocketBytes(data) }
        : undefined;
      this.handleMessage(message, traffic);
    });

    this.socket.on('close', () => {
      logger.debug(this.context, 'Socket connection closed');

      this.releaseSubscriptions();
      onClose();
    });
  }

  public getDeviceId() {
    return this.context.deviceId;
  }

  public getAccountId() {
    return this.context.accountId;
  }

  public sendMessage(message: Message, workspaceId?: string, spaceId?: string) {
    if (this.closed) return;
    const payload = JSON.stringify(message);
    if (!usageEnabled()) {
      this.socket.send(payload);
      return;
    }
    const bytes = Buffer.byteLength(payload);
    this.socket.send(payload, (error) => {
      if (!error) recordTraffic('tx', bytes, workspaceId, spaceId);
    });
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
    logger.debug(
      {
        context: this.context,
        message,
      },
      `New socket message`
    );

    try {
      if (message.type === 'synchronizer.input') {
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
            logger.warn(error, 'Could not watch workspace updates');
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
    event: Event
  ) {
    const { synchronizer } = pending;
    const ownsRequest = () =>
      user.synchronizers.get(synchronizer.id) === pending;
    if (!pending.waitingForEvent || !ownsRequest()) return;
    const output = await synchronizer.fetchDataFromEvent(event);
    if (!output || !ownsRequest()) return;
    const access = await this.getSynchronizerAccess(user, synchronizer);
    if (!ownsRequest()) return;
    this.removePending(user, synchronizer.id);
    if (access)
      this.sendMessage(output, user.user.workspaceId, syncSpace(access));
  }

  private async wakePending(
    user: SocketUser,
    pending: PendingSynchronization,
    event: Event
  ) {
    pending.deferredEvent = event;
    if (!pending.waitingForEvent || pending.fetching) return;
    pending.fetching = true;
    try {
      while (
        pending.deferredEvent &&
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

  private setPending(user: SocketUser, pending: PendingSynchronization) {
    const { synchronizer } = pending;
    this.removePending(user, synchronizer.id);
    user.synchronizers.set(synchronizer.id, pending);
    pending.unsubscribe = this.documentUpdates.subscribe(
      user.user.workspaceId,
      synchronizer.input,
      async (event, windows) => {
        if (synchronizer.input.type !== 'document.scoped.updates') {
          await this.wakePending(user, pending, event);
        } else if (pending.fetching) {
          pending.wakeWindows = windows;
        } else {
          await this.fetchScopedDocument(user, pending, windows);
        }
      }
    );
  }

  private removePending(user: SocketUser, id: string) {
    user.synchronizers.get(id)?.unsubscribe?.();
    user.synchronizers.delete(id);
  }

  private async handleSynchronizerInput(
    message: SynchronizerInputMessage,
    traffic?: ReceivedTraffic
  ) {
    if (
      isChatScopedSync(message.input) &&
      (message.chatEnabled ?? true) !== config.chat.enabled
    ) {
      return;
    }
    const user = await this.getOrCreateUser(message.userId);
    if (this.closed || user === null) {
      return;
    }
    if (traffic) traffic.workspaceId = user.user.workspaceId;

    const synchronizer = this.buildSynchronizer(message, user);
    if (synchronizer === null) {
      return;
    }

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
    try {
      const access = await this.getSynchronizerAccess(user, synchronizer);
      if (traffic) traffic.spaceId = syncSpace(access);
      if (!access || user.synchronizers.get(synchronizer.id) !== pending) {
        return;
      }
      const output = await synchronizer.fetchData();
      if (user.synchronizers.get(synchronizer.id) !== pending) return;
      if (output === null) {
        pending.waitingForEvent = true;
        if (pending.deferredEvent)
          await this.wakePending(user, pending, pending.deferredEvent);
        if (
          input.type === 'node.updates' &&
          message.notifyCaughtUp === true &&
          user.synchronizers.get(synchronizer.id) === pending
        ) {
          const access = await this.getSynchronizerAccess(user, synchronizer);
          if (access && user.synchronizers.get(synchronizer.id) === pending) {
            this.sendMessage(
              synchronizer.caughtUp(),
              user.user.workspaceId,
              syncSpace(access)
            );
          }
        }
        return;
      }

      const sendAccess = await this.getSynchronizerAccess(user, synchronizer);
      if (sendAccess && user.synchronizers.get(synchronizer.id) === pending) {
        this.sendMessage(output, user.user.workspaceId, syncSpace(sendAccess));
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
        if (!access) return;
        const output = await synchronizer.fetchData(eventWindows);
        if (!ownsRequest()) return;
        if (output) {
          const sendAccess = await this.getSynchronizerAccess(
            user,
            synchronizer
          );
          if (sendAccess && ownsRequest()) {
            this.sendMessage(
              output,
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
      logger.warn(error, 'Could not send a scoped document update');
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
    if ('rootId' in input && typeof input.rootId === 'string') {
      return getRootSyncAccess(
        user.user.workspaceId,
        user.user.userId,
        input.rootId
      );
    }
    const member = await database
      .selectFrom('users')
      .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
      .select('users.id')
      .where('users.id', '=', user.user.userId)
      .where('users.workspace_id', '=', user.user.workspaceId)
      .where('users.status', '=', UserStatus.Active)
      .where('users.role', '!=', 'none')
      .where('workspaces.status', '=', WorkspaceStatus.Active)
      .executeTakeFirst();
    return !!member;
  }

  private buildSynchronizer(
    message: SynchronizerInputMessage,
    user: SocketUser
  ): BaseSynchronizer<SynchronizerInput> | null {
    const cursor = message.cursor;
    if (
      (message.input.type === 'record.activity' ||
        message.input.type === 'document.scoped.updates') &&
      (typeof cursor !== 'string' ||
        !/^[0-9]{1,19}$/.test(cursor) ||
        BigInt(cursor) > 9223372036854775807n)
    )
      return null;

    if (message.input.type === 'users') {
      return new UserSynchronizer(message.id, user.user, message.input, cursor);
    } else if (message.input.type === 'collaborations') {
      return new CollaborationSynchronizer(
        message.id,
        user.user,
        message.input,
        cursor
      );
    } else if (message.input.type === 'node.updates') {
      if (!user.rootIds.has(message.input.rootId)) {
        return null;
      }

      return new NodeUpdatesSynchronizer(
        message.id,
        user.user,
        message.input,
        cursor
      );
    } else if (message.input.type === 'node.reactions') {
      return new NodeReactionSynchronizer(
        message.id,
        user.user,
        message.input,
        cursor
      );
    } else if (message.input.type === 'node.interactions') {
      return new NodeInteractionSynchronizer(
        message.id,
        user.user,
        message.input,
        cursor
      );
    } else if (message.input.type === 'node.tombstones') {
      if (!user.rootIds.has(message.input.rootId)) {
        return null;
      }

      return new NodeTombstoneSynchronizer(
        message.id,
        user.user,
        message.input,
        cursor
      );
    } else if (message.input.type === 'record.activity') {
      if (!user.rootIds.has(message.input.rootId)) return null;
      return new RecordActivitySynchronizer(
        message.id,
        user.user,
        message.input,
        cursor
      );
    } else if (message.input.type === 'document.scoped.updates') {
      if (
        typeof message.input.documentId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,30}$/.test(message.input.documentId)
      )
        return null;
      return new DocumentUpdateSynchronizer(
        message.id,
        user.user,
        message.input,
        cursor
      );
    } else if (message.input.type === 'document.updates') {
      if (!user.rootIds.has(message.input.rootId)) return null;
      return new DocumentUpdateSynchronizer(
        message.id,
        user.user,
        message.input,
        cursor
      );
    }

    return null;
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

    const collaborations = await database
      .selectFrom('collaborations')
      .selectAll()
      .where('collaborator_id', '=', userId)
      .execute();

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

    const rootIds = new Set<string>();
    for (const collaboration of collaborations) {
      if (collaboration.deleted_at) {
        continue;
      }

      rootIds.add(collaboration.node_id);
    }

    const socketUser: SocketUser = {
      user: connectedUser,
      rootIds,
      synchronizers: new Map(),
    };

    this.users.set(userId, socketUser);
    return socketUser;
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
