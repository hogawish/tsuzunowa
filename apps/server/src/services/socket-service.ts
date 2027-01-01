import { randomBytes } from 'node:crypto';

import { WebSocket } from 'ws';

import {
  IP_NOT_ALLOWED_SOCKET_CODE,
  SESSION_EXPIRED_SOCKET_CODE,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createLogger } from '@colanode/server/lib/logger';
import {
  findEndedSessions,
  readActiveProvider,
} from '@colanode/server/lib/sign-in-provider/settings';
import { DocumentUpdateRouter } from '@colanode/server/services/document-update-router';
import { ipRestriction } from '@colanode/server/services/ip-restriction-service';
import { NodeUpdateFeeds } from '@colanode/server/services/node-update-feeds';
import { SocketConnection } from '@colanode/server/services/socket-connection';
import { SocketSyncReaders } from '@colanode/server/services/socket-sync-readers';
import type { DocumentUpdateWindows } from '@colanode/server/synchronizers/document-updates';
import { ClientContext, AccountContext } from '@colanode/server/types/api';
import { SocketContext } from '@colanode/server/types/sockets';

const SOCKET_SETUP_TIMEOUT_MS = 5000;
// Reading everything again happens on all servers at the same time, so each
// one leaves the database room for everybody else.
const REREAD_TOGETHER = 4;
const REREAD_REST_MS = 20;
const REREAD_RETRY_MS = 5_000;
const DEVICES_AT_ONCE = 1_000;
const getTicketRedisKey = (id: string) => `socket:${id}`;
const logger = createLogger('server:service:socket-service');

const rest = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

const CHECK_SESSIONS_MS = 60_000;

class SocketService {
  private readonly connections: Map<string, SocketConnection> = new Map();
  private readonly documentUpdates = new DocumentUpdateRouter();
  private readonly nodeUpdates = new NodeUpdateFeeds();
  private readonly syncReaders = new SocketSyncReaders((workspaceId) =>
    this.connectedUserIds(workspaceId)
  );

  private rereading = false;
  private rereadAgain = false;

  constructor() {
    ipRestriction.onApplied(() => this.closeRefused());
    setInterval(() => void this.checkSessions(), CHECK_SESSIONS_MS).unref();
    eventBus.subscribe((event) => {
      if (event.type === 'device.deleted') {
        const connection = this.connections.get(event.deviceId);
        if (connection) {
          this.connections.delete(event.deviceId);
          connection.close(
            event.reason ? SESSION_EXPIRED_SOCKET_CODE : undefined
          );
        }

        return;
      }

      if (event.type === 'document.updated') return;
      if (event.type === 'ip-restriction.updated') return;
      if (event.type === 'events.missed') {
        void this.rereadAll();
        return;
      }
      if (event.type === 'sign-in-provider.updated') {
        void this.checkSessions(true);
        return;
      }
      if (event.type === 'document.update.created') {
        this.documentUpdates
          .publish(event)
          .catch(() => logger.warn('Could not notify document subscribers'));
        return;
      }

      if (event.type === 'node.created' || event.type === 'node.updated') {
        void this.nodeUpdates.publish(event);
        return;
      }

      for (const connection of this.connections.values()) {
        // handleEvent is async; without this catch a rejection left no trace.
        connection
          .handleEvent(event)
          .catch((error) => connection.logEventFailure(error));
      }
    });
  }

  /**
   * Ends the connections whose session is over. Nothing announces that days
   * have passed, so this also runs every minute while a provider is connected.
   */
  private async checkSessions(changed = false) {
    try {
      if (this.connections.size === 0) return;
      if (changed || (await readActiveProvider())) await this.closeSignedOut();
    } catch (error) {
      logger.warn(error, 'Could not check whether sessions are over');
    }
  }

  /** Ends the connections whose address may no longer use the server. */
  private closeRefused() {
    for (const [deviceId, connection] of this.connections) {
      if (ipRestriction.check(connection.getAddress()) !== 'refused') continue;
      this.connections.delete(deviceId);
      connection.close(IP_NOT_ALLOWED_SOCKET_CODE);
    }
  }

  /**
   * Makes up for events that did not arrive. Who must not see something any
   * more comes first, on every connection, and the content after that.
   */
  private async rereadAll() {
    if (this.rereading) {
      this.rereadAgain = true;
      // Those who were signed out do not wait for the round that is running.
      await this.closeSignedOut().catch(() => undefined);
      return;
    }
    this.rereading = true;
    try {
      do {
        this.rereadAgain = false;
        let complete = true;
        try {
          await this.closeSignedOut();
        } catch (error) {
          complete = false;
          logger.warn(error, 'Could not look for devices that were signed out');
        }
        const windows: DocumentUpdateWindows = new Map();
        for (const read of [
          (connection: SocketConnection) => connection.rereadAccess(),
          (connection: SocketConnection) => connection.rereadContent(windows),
        ])
          complete = (await this.forEachConnection(read)) && complete;
        if (!complete) {
          this.rereadAgain = true;
          await rest(REREAD_RETRY_MS);
        }
      } while (this.rereadAgain);
    } finally {
      this.rereading = false;
    }
  }

  /** Tells whether it worked for all of them. */
  private async forEachConnection(
    work: (connection: SocketConnection) => Promise<void>
  ): Promise<boolean> {
    const connections = [...this.connections.values()];
    let complete = true;
    await Promise.all(
      Array.from({ length: REREAD_TOGETHER }, async () => {
        for (
          let connection = connections.shift();
          connection;
          connection = connections.shift()
        ) {
          try {
            await work(connection);
          } catch (error) {
            complete = false;
            connection.logEventFailure(error);
          }
          await rest(REREAD_REST_MS);
        }
      })
    );
    return complete;
  }

  private async closeSignedOut() {
    const connections = [...this.connections];
    for (let i = 0; i < connections.length; i += DEVICES_AT_ONCE) {
      const some = connections.slice(i, i + DEVICES_AT_ONCE);
      const ended = await findEndedSessions(some.map(([deviceId]) => deviceId));
      for (const [deviceId, connection] of some) {
        if (!ended.has(deviceId)) continue;
        if (this.connections.get(deviceId) === connection)
          this.connections.delete(deviceId);
        connection.close(SESSION_EXPIRED_SOCKET_CODE);
      }
    }
  }

  /** How many are connected. Who they are does not leave this class. */
  public count() {
    const people = new Set<string>();
    for (const connection of this.connections.values())
      people.add(connection.getAccountId());
    return { people: people.size, connections: this.connections.size };
  }

  public connectedUserIds(workspaceId: string) {
    const ids = new Set<string>();
    for (const connection of this.connections.values()) {
      for (const id of connection.connectedUserIds(workspaceId)) ids.add(id);
    }
    return [...ids];
  }

  public async initSocket(account: AccountContext, client: ClientContext) {
    // The ID is all that is needed to open the connection, so it is random
    // rather than derived from the time like other IDs.
    const id = randomBytes(32).toString('base64url');
    const context: SocketContext = {
      id,
      accountId: account.id,
      deviceId: account.deviceId,
      client,
    };

    await redis.set(getTicketRedisKey(id), JSON.stringify(context), {
      expiration: {
        type: 'EX',
        value: 60,
      },
    });

    return id;
  }

  public async addConnection(
    id: string,
    socket: WebSocket,
    ip?: string
  ): Promise<boolean> {
    // The peer may send its first subscription as soon as the upgrade is
    // acknowledged, while the one-time socket context is still in Redis.
    socket.pause();
    const setup = new AbortController();
    const cancel = () => setup.abort();
    socket.once('close', cancel);
    const timer = setTimeout(cancel, SOCKET_SETUP_TIMEOUT_MS).unref();
    const cancelled = new Promise<null>((resolve) =>
      setup.signal.addEventListener('abort', () => resolve(null), {
        once: true,
      })
    );

    try {
      const context = await Promise.race([
        this.fetchSocketContext(id, setup.signal),
        cancelled,
      ]);
      if (
        !context ||
        setup.signal.aborted ||
        socket.readyState !== WebSocket.OPEN
      )
        return false;
      // The ticket may have been asked for from another address.
      if (ip !== undefined) context.client.ip = ip;

      const existingConnection = this.connections.get(context.deviceId);
      const connection = new SocketConnection(
        context,
        socket,
        () => {
          if (this.connections.get(context.deviceId) === connection)
            this.connections.delete(context.deviceId);
        },
        this.documentUpdates,
        this.nodeUpdates,
        this.syncReaders
      );
      this.connections.set(context.deviceId, connection);
      existingConnection?.close();
      // The setting can have changed since the request was let in.
      if (ipRestriction.check(connection.getAddress()) === 'refused') {
        this.connections.delete(context.deviceId);
        connection.close(IP_NOT_ALLOWED_SOCKET_CODE);
        return false;
      }

      // Register before checking the device so deletion during the query
      // closes this connection too. Messages stay paused until both checks.
      try {
        const known = await database
          .selectFrom('devices')
          .where('id', '=', context.deviceId)
          .where('account_id', '=', context.accountId)
          .select('id')
          .executeTakeFirst();
        const device =
          known && !(await findEndedSessions([known.id])).has(known.id);
        if (this.connections.get(context.deviceId) !== connection) return false;
        if (
          device &&
          !setup.signal.aborted &&
          socket.readyState === WebSocket.OPEN
        ) {
          return true;
        }
        this.connections.delete(context.deviceId);
        connection.close(device ? undefined : SESSION_EXPIRED_SOCKET_CODE);
        return false;
      } catch (error) {
        if (this.connections.get(context.deviceId) === connection) {
          this.connections.delete(context.deviceId);
        }
        connection.close();
        throw error;
      }
    } catch (error) {
      if (setup.signal.aborted) return false;
      throw error;
    } finally {
      clearTimeout(timer);
      socket.off('close', cancel);
      cancel();
      socket.resume();
    }
  }

  private async fetchSocketContext(
    id: string,
    signal: AbortSignal
  ): Promise<SocketContext | null> {
    // Reading and removing are one step, so a ticket opens one connection.
    const data = await redis
      .withAbortSignal(signal)
      .getDel(getTicketRedisKey(id));
    return data ? JSON.parse(data) : null;
  }
}

export const socketService = new SocketService();
