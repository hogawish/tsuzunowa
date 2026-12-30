import WebSocket from 'isomorphic-ws';

import { BackoffCalculator } from '@colanode/client/lib/backoff-calculator';
import { eventBus } from '@colanode/client/lib/event-bus';
import { parseApiError } from '@colanode/client/lib/ky';
import { syncMetrics } from '@colanode/client/lib/sync-metrics';
import { AccountService } from '@colanode/client/services/accounts/account-service';
import {
  ApiErrorCode,
  IP_NOT_ALLOWED_SOCKET_CODE,
  Message,
  SESSION_EXPIRED_SOCKET_CODE,
  SocketInitOutput,
  createDebugger,
} from '@colanode/core';

const debug = createDebugger('desktop:service:account-socket');

export class AccountSocket {
  private readonly account: AccountService;

  private socket: WebSocket | null;
  private backoffCalculator: BackoffCalculator;
  private closingCount: number;
  private readonly watchedUsers = new Set<string>();
  private negotiatedChatEnabled: boolean | undefined;
  private connectingToken: string | null = null;

  constructor(account: AccountService) {
    this.account = account;
    this.socket = null;
    this.backoffCalculator = new BackoffCalculator();
    this.closingCount = 0;
  }

  public async init(): Promise<void> {
    const token = this.account.token;
    if (
      !token ||
      !this.account.server.isAvailable ||
      this.connectingToken === token
    ) {
      return;
    }

    debug(`Initializing socket connection for account ${this.account.id}`);

    if (this.socket && this.isConnected()) {
      return;
    }

    if (!this.backoffCalculator.canRetry()) {
      return;
    }

    this.connectingToken = token;
    let response: SocketInitOutput;
    try {
      response = await this.account.client
        .post('v1/sockets', syncMetrics?.httpOptions('socketSetup'))
        .json<SocketInitOutput>();
    } catch (error) {
      const { code } = await parseApiError(error);
      if (
        code === ApiErrorCode.SessionExpired ||
        code === ApiErrorCode.TokenInvalid
      ) {
        await this.account.requireReauthentication(token);
      } else if (this.account.token === token) {
        this.backoffCalculator.increaseError();
        debug('Could not open socket connection', error);
      }
      return;
    } finally {
      if (this.connectingToken === token) this.connectingToken = null;
    }
    if (this.account.token !== token) return;

    const socket = new WebSocket(
      `${this.account.server.socketBaseUrl}/v1/sockets/${response.id}`
    );
    this.socket = socket;
    this.negotiatedChatEnabled = response.chatEnabled ?? true;

    socket.onmessage = async (event: WebSocket.MessageEvent) => {
      if (this.socket !== socket) return;
      const data: string = event.data.toString();
      const message: Message = JSON.parse(data);
      if (typeof event.data === 'string') {
        syncMetrics?.socket('received', data, message.type);
      }

      debug(
        `Received message of type ${message.type} for account ${this.account.id}`
      );

      eventBus.publish({
        type: 'account.connection.message.received',
        accountId: this.account.id,
        message,
      });
    };

    socket.onopen = () => {
      if (this.socket !== socket) return;
      debug(`Socket connection for account ${this.account.id} opened`);

      this.backoffCalculator.reset();
      this.watchedUsers.clear();
      eventBus.publish({
        type: 'account.connection.opened',
        accountId: this.account.id,
      });
    };

    socket.onerror = () => {
      if (this.socket !== socket) return;
      debug(`Socket connection for account ${this.account.id} errored`);
      this.backoffCalculator.increaseError();
      eventBus.publish({
        type: 'account.connection.closed',
        accountId: this.account.id,
      });
    };

    socket.onclose = (event: WebSocket.CloseEvent) => {
      if (this.socket !== socket) return;
      if (event.code === SESSION_EXPIRED_SOCKET_CODE) {
        void this.account
          .requireReauthentication(token)
          .catch((error) => debug('Could not record expired session', error));
        return;
      }
      debug(`Socket connection for account ${this.account.id} closed`);
      this.backoffCalculator.increaseError();
      if (event.code === IP_NOT_ALLOWED_SOCKET_CODE) {
        // Asks the server right away, which also tells the person why.
        void this.account.server
          .sync()
          .catch((error) => debug('Could not check the server', error));
      }
      eventBus.publish({
        type: 'account.connection.closed',
        accountId: this.account.id,
      });
    };
  }

  public isConnected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  public get chatEnabled(): boolean {
    return (
      this.negotiatedChatEnabled ??
      this.account.server.server.attributes.chatEnabled !== false
    );
  }

  public watchWorkspace(userId: string): void {
    if (this.watchedUsers.has(userId)) return;
    if (this.send({ type: 'workspace.watch', userId })) {
      this.watchedUsers.add(userId);
    }
  }

  public send(message: Message): boolean {
    if (this.socket && this.isConnected()) {
      debug(
        `Sending message of type ${message.type} for account ${this.account.id}`
      );

      const data = JSON.stringify(message);
      this.socket.send(data);
      syncMetrics?.socket('sent', data, message.type);
      return true;
    }

    return false;
  }

  public close(): void {
    if (this.socket) {
      debug(`Closing socket connection for account ${this.account.id}`);
      this.socket.close();
      this.socket = null;
    }
  }

  public reconnect(): void {
    this.close();
    this.backoffCalculator.reset();
    this.checkConnection();
  }

  /** Opens a new connection and tells whether that worked. */
  public async testConnection(timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout;
    this.reconnect();
    while (!this.isConnected()) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return true;
  }

  public checkConnection(): void {
    try {
      debug(`Checking connection for account ${this.account.id}`);
      if (!this.account.server.isAvailable) {
        return;
      }

      if (this.isConnected()) {
        return;
      }

      if (this.socket == null || this.socket.readyState === WebSocket.CLOSED) {
        void this.init().catch((error) =>
          debug('Could not initialize socket', error)
        );
        return;
      }

      if (this.socket.readyState === WebSocket.CLOSING) {
        this.closingCount++;

        if (this.closingCount > 50) {
          this.socket.terminate();
          this.closingCount = 0;
        }
      }
    } catch (error) {
      debug(
        `Error checking connection for account ${this.account.id}: ${error}`
      );
    }
  }
}
