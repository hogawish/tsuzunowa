import { WebSocket } from 'ws';

import { generateId, IdType } from '@colanode/core';
import { redis } from '@colanode/server/data/redis';
import { eventBus } from '@colanode/server/lib/event-bus';
import { SocketConnection } from '@colanode/server/services/socket-connection';
import { ClientContext, AccountContext } from '@colanode/server/types/api';
import { SocketContext } from '@colanode/server/types/sockets';

class SocketService {
  private readonly connections: Map<string, SocketConnection> = new Map();

  constructor() {
    eventBus.subscribe((event) => {
      if (event.type === 'device.deleted') {
        const connection = this.connections.get(event.deviceId);
        if (connection) {
          connection.close();
          this.connections.delete(event.deviceId);
        }

        return;
      }

      for (const connection of this.connections.values()) {
        connection.handleEvent(event);
      }
    });
  }

  public async initSocket(account: AccountContext, client: ClientContext) {
    const id = generateId(IdType.Socket);
    const context: SocketContext = {
      id,
      accountId: account.id,
      deviceId: account.deviceId,
      client,
    };

    await redis.set(id, JSON.stringify(context), {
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
    try {
      const context = await this.fetchSocketContext(id);
      if (!context || socket.readyState !== WebSocket.OPEN) return false;

      const existingConnection = this.connections.get(context.deviceId);
      const connection = new SocketConnection(context, socket, () => {
        if (this.connections.get(context.deviceId) === connection)
          this.connections.delete(context.deviceId);
      });
      this.connections.set(context.deviceId, connection);
      existingConnection?.close();
      return true;
    } finally {
      socket.resume();
    }
  }

  private async fetchSocketContext(id: string): Promise<SocketContext | null> {
    const data = await redis.get(id);
    if (!data) {
      return null;
    }

    await redis.del(id);
    return JSON.parse(data);
  }
}

export const socketService = new SocketService();
