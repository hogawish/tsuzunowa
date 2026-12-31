import WebSocket from 'isomorphic-ws';
import { HTTPError } from 'ky';

import { eventBus } from '@colanode/client/lib/event-bus';
import { parseApiError } from '@colanode/client/lib/ky';
import {
  RECONNECT,
  reconnectDelay,
} from '@colanode/client/lib/reconnect-delay';
import { readRetryAfter } from '@colanode/client/lib/retry-after';
import { RetryTime } from '@colanode/client/lib/retry-times';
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

/** Longer timers run out at once. The try then sees that it is too early. */
const longestTimer = 60 * 60 * 1000;

/** Why a lost connection should be tried sooner than planned. */
export type ConnectionWakeReason = 'online' | 'shown' | 'edit';

export class AccountSocket {
  private readonly account: AccountService;

  private socket: WebSocket | null;
  private closingCount: number;
  private failures = 0;
  private lastTryAt = 0;
  private openedAt = 0;
  // What the server said about connections of this device.
  private readonly retryTime = new RetryTime((until) => {
    void this.account
      .keepConnectionWait(until)
      .catch((error) => debug('Could not keep when to try again', error));
  });
  private nextTry: { at: number; timer: ReturnType<typeof setTimeout> } | null =
    null;
  // Changes when the connection is closed on purpose. What was still under way
  // for the previous one is then dropped.
  private generation = 0;
  private trying = false;
  // While the account is being removed from this device, and after that.
  private pauses = 0;
  private disposed = false;
  private readonly watchedUsers = new Set<string>();
  private negotiatedChatEnabled: boolean | undefined;

  constructor(account: AccountService) {
    this.account = account;
    this.socket = null;
    this.closingCount = 0;
  }

  /** Opens a connection if there is none, and plans the next try if it fails. */
  private async connect(): Promise<void> {
    this.cancelNextTry();
    if (this.isPaused || !this.account.token) return;
    if (this.trying || this.isOpenOrOpening()) return;
    if (this.hasToWait()) return;

    const generation = this.generation;
    this.trying = true;
    this.lastTryAt = Date.now();
    try {
      if (!this.account.server.isAvailable) {
        const answers = await this.account.server
          .sync({ retry: 0 })
          .catch(() => false);
        if (this.generation !== generation) return;
        if (!answers) {
          this.failed();
          return;
        }
      }
      // Other answers may have come in meanwhile.
      if (!this.hasToWait()) await this.open(generation);
    } finally {
      if (this.generation === generation) this.trying = false;
    }
  }

  private async open(generation: number): Promise<void> {
    const token = this.account.token;
    if (!token) return;
    debug(`Initializing socket connection for account ${this.account.id}`);

    let response: SocketInitOutput;
    try {
      response = await this.account.client
        .post('v1/sockets', syncMetrics?.httpOptions('socketSetup'))
        .json<SocketInitOutput>();
    } catch (error) {
      // Also when this try was given up. The next one has to wait as well.
      this.noteWait(error);
      const { code } = await parseApiError(error);
      if (this.generation !== generation) return;
      if (
        code === ApiErrorCode.SessionExpired ||
        code === ApiErrorCode.TokenInvalid
      ) {
        await this.account.requireReauthentication(token);
      } else if (this.account.token === token) {
        debug('Could not open socket connection', error);
        this.failed();
      }
      return;
    }
    if (this.generation !== generation || this.account.token !== token) return;
    // An earlier try can be told to wait after this one was let in.
    if (this.hasToWait()) return;

    const socket = new WebSocket(
      `${this.account.server.socketBaseUrl}/v1/sockets/${response.id}`
    );
    this.socket = socket;
    this.negotiatedChatEnabled = response.chatEnabled ?? true;
    this.openedAt = 0;
    const openLimit = setTimeout(() => {
      if (this.socket !== socket) return;
      debug(`Socket connection for account ${this.account.id} did not open`);
      this.socket = null;
      socket.close();
      this.failed();
    }, RECONNECT.open);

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
      clearTimeout(openLimit);
      if (this.socket !== socket) return;
      debug(`Socket connection for account ${this.account.id} opened`);

      this.openedAt = Date.now();
      this.cancelNextTry();
      this.watchedUsers.clear();
      eventBus.publish({
        type: 'account.connection.opened',
        accountId: this.account.id,
      });
    };

    // A close always follows, and is where the next try is planned.
    socket.onerror = () => {
      debug(`Socket connection for account ${this.account.id} errored`);
    };

    socket.onclose = (event: WebSocket.CloseEvent) => {
      clearTimeout(openLimit);
      if (this.socket !== socket) return;
      if (event.code === SESSION_EXPIRED_SOCKET_CODE) {
        void this.account
          .requireReauthentication(token)
          .catch((error) => debug('Could not record expired session', error));
        return;
      }
      debug(`Socket connection for account ${this.account.id} closed`);
      if (event.code === IP_NOT_ALLOWED_SOCKET_CODE) {
        // Asks the server right away, which also tells the person why. Trying
        // again from the same address does not help.
        void this.account.server
          .sync()
          .catch((error) => debug('Could not check the server', error));
      } else if (
        this.openedAt > 0 &&
        Date.now() - this.openedAt >= RECONNECT.stable
      ) {
        this.failures = 0;
        this.planTry(Date.now() + reconnectDelay(0));
      } else {
        this.failed();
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

  private isOpenOrOpening(): boolean {
    return (
      this.socket !== null &&
      (this.socket.readyState === WebSocket.CONNECTING || this.isConnected())
    );
  }

  private get isPaused(): boolean {
    return this.disposed || this.pauses > 0;
  }

  /**
   * The server asked for no new try before this time. Nothing else decides
   * that, and so not whether the server seems to be available either.
   */
  public get waitUntil(): number {
    return Math.max(this.retryTime.at, this.account.server.retryAt);
  }

  /** Plans the next try for when the wait is over, if there is one. */
  private hasToWait(): boolean {
    if (Date.now() >= this.waitUntil) return false;
    this.planTry(this.waitUntil);
    return true;
  }

  /** Goes on with a wait from before this tab had the connection. */
  public restoreWait(until: number): void {
    this.retryTime.restore(until);
  }

  private noteWait(error: unknown): void {
    if (!(error instanceof HTTPError)) return;
    const { status, headers } = error.response;
    const wait =
      readRetryAfter(headers) ??
      (status === 429 ? RECONNECT.refused : undefined);
    if (wait !== undefined) this.retryTime.waitFor(wait);
  }

  private failed(): void {
    this.failures += 1;
    // The regular check of the server notices when this address is let in.
    if (this.account.server.isRefused) return;
    this.planTry(
      Math.max(Date.now() + reconnectDelay(this.failures), this.waitUntil)
    );
  }

  /** Tries at this time, or sooner if that was planned already. */
  private planTry(at: number): void {
    if (this.isPaused) return;
    if (this.nextTry && this.nextTry.at <= at) return;
    this.cancelNextTry();
    const timer = setTimeout(
      () => {
        this.nextTry = null;
        this.tryNow();
      },
      Math.min(Math.max(0, at - Date.now()), longestTimer)
    );
    this.nextTry = { at, timer };
  }

  private cancelNextTry(): void {
    if (this.nextTry) clearTimeout(this.nextTry.timer);
    this.nextTry = null;
  }

  private tryNow(): void {
    void this.connect().catch((error) =>
      debug('Could not initialize socket', error)
    );
  }

  /** Somebody needs the connection, or the network has just come back. */
  public wake(reason: ConnectionWakeReason): void {
    if (this.isPaused || !this.account.token) return;
    const now = Date.now();
    if (reason === 'online') {
      if (this.trying || this.isOpenOrOpening()) {
        // Every open tab reports this.
        const since = this.isConnected() ? this.openedAt : this.lastTryAt;
        if (now - since < RECONNECT.gap) return;
        // It may have died with the network without anybody being told.
        this.close();
        eventBus.publish({
          type: 'account.connection.closed',
          accountId: this.account.id,
        });
      }
      this.failures = 0;
      this.planTry(
        Math.max(now, this.waitUntil) + Math.random() * RECONNECT.online
      );
      return;
    }
    if (this.trying || this.isOpenOrOpening()) return;
    if (reason === 'edit' && this.account.server.isRefused) return;
    this.planTry(Math.max(now, this.waitUntil, this.lastTryAt + RECONNECT.gap));
  }

  public close(): void {
    this.generation += 1;
    this.trying = false;
    this.cancelNextTry();
    if (this.socket) {
      debug(`Closing socket connection for account ${this.account.id}`);
      this.socket.close();
      this.socket = null;
    }
  }

  /**
   * Opens no new connection until the returned function is called. One that is
   * open stays, as it asks for nothing.
   */
  public pause(): () => void {
    this.pauses += 1;
    if (this.isConnected()) this.cancelNextTry();
    else this.close();
    let isOver = false;
    return () => {
      if (isOver) return;
      isOver = true;
      this.pauses -= 1;
      this.tryNow();
    };
  }

  /** Closes the connection for good. */
  public dispose(): void {
    this.disposed = true;
    this.close();
  }

  public reconnect(): void {
    this.close();
    this.failures = 0;
    this.checkConnection();
  }

  /**
   * Opens a new connection and tells whether that worked. It does not when the
   * server asked to wait for longer than that. The open one then stays.
   */
  public async testConnection(timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout;
    if (this.waitUntil >= deadline) return false;
    this.reconnect();
    while (!this.isConnected()) {
      if (Date.now() >= deadline || this.waitUntil >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return true;
  }

  public checkConnection(): void {
    try {
      debug(`Checking connection for account ${this.account.id}`);
      if (!this.account.server.isAvailable) {
        // Nothing else is planned when this tab has just taken over.
        if (!this.isOpenOrOpening()) this.hasToWait();
        return;
      }

      if (this.isConnected()) {
        return;
      }

      if (this.socket == null || this.socket.readyState === WebSocket.CLOSED) {
        this.tryNow();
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
