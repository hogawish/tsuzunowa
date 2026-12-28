import { randomBytes } from 'node:crypto';

import { WebSocket } from 'ws';

import { SESSION_EXPIRED_SOCKET_CODE } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createLogger } from '@colanode/server/lib/logger';
import { DocumentUpdateRouter } from '@colanode/server/services/document-update-router';
import { SocketConnection } from '@colanode/server/services/socket-connection';
import { ClientContext, AccountContext } from '@colanode/server/types/api';
import { SocketContext } from '@colanode/server/types/sockets';

const SOCKET_SETUP_TIMEOUT_MS = 5000;
const getTicketRedisKey = (id: string) => `socket:${id}`;
const logger = createLogger('server:service:socket-service');

class SocketService {
  private readonly connections: Map<string, SocketConnection> = new Map();
  private readonly documentUpdates = new DocumentUpdateRouter();

  constructor() {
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
      if (event.type === 'document.update.created') {
        this.documentUpdates
          .publish(event)
          .catch(() => logger.warn('Could not notify document subscribers'));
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

  /** How many are connected. Who they are does not leave this class. */
  public count() {
    const people = new Set<string>();
    for (const connection of this.connections.values())
      people.add(connection.getAccountId());
    return { people: people.size, connections: this.connections.size };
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

  public async addConnection(id: string, socket: WebSocket): Promise<boolean> {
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

      const existingConnection = this.connections.get(context.deviceId);
      const connection = new SocketConnection(
        context,
        socket,
        () => {
          if (this.connections.get(context.deviceId) === connection)
            this.connections.delete(context.deviceId);
        },
        this.documentUpdates
      );
      this.connections.set(context.deviceId, connection);
      existingConnection?.close();

      // Register before checking the device so deletion during the query
      // closes this connection too. Messages stay paused until both checks.
      try {
        const device = await database
          .selectFrom('devices')
          .where('id', '=', context.deviceId)
          .where('account_id', '=', context.accountId)
          .select('id')
          .executeTakeFirst();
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
