import { sha256 } from 'js-sha256';
import { sql } from 'kysely';
import ms from 'ms';

import { eventBus } from '@colanode/client/lib/event-bus';
import { EventLoop } from '@colanode/client/lib/event-loop';
import { SyncWaitError } from '@colanode/client/lib/sync-wait';
import { WorkspaceAccount } from '@colanode/client/services/accounts/workspace-account';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  isOpenDocumentInput,
  readsBlockText,
  SynchronizerOutputMessage,
  SynchronizerInputMessage,
  SynchronizerInput,
  SynchronizerMap,
  createDebugger,
  isChatScopedSync,
  Message,
  type NodeState,
} from '@colanode/core';

export type SynchronizerStatus = 'idle' | 'waiting' | 'processing';

const debug = createDebugger('desktop:synchronizer');
const MAX_CONSECUTIVE_FAILURES = 5;
const BLOCKED_RETRY_DELAY = ms('1 minute');
const DEFAULT_APPLY_BATCH = 16;

export class Synchronizer<TInput extends SynchronizerInput> {
  private id: string;
  private readonly input: TInput;
  private readonly workspace: WorkspaceService;
  private readonly connection: WorkspaceAccount['socket'];
  private readonly baseCursorKey: string;
  private cursorKey: string;
  private loadingCursor = false;
  private readonly eventLoop: EventLoop;
  private readonly eventSubscriptionId: string;

  private readonly processor: (
    data: SynchronizerMap[TInput['type']]['data']
  ) => Promise<void>;

  private status: SynchronizerStatus = 'idle';
  private cursor: string = '0';
  private initialized: boolean = false;
  private destroyed = false;
  private processing: Promise<void> | null = null;
  private consecutiveFailures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private blockedNotification = false;
  // While another root is being read first, this one asks for nothing.
  private deferred = false;
  private drained = false;
  // Local eligibility only. Never save a second cursor or change delivery.
  private initialRead = false;
  public get readingFirst() {
    return (
      this.initialRead &&
      !this.destroyed &&
      this.cursorKey === this.requestedCursorKey()
    );
  }
  /** The first read was begun before this start, and never came to its end. */
  public continueFirstRead(): void {
    if (!this.drained) this.initialRead = true;
  }
  // Told when this stream starts or stops having something left to read.
  public onCaughtUpChange: ((caughtUp: boolean) => void) | undefined;
  // Given a whole batch before it is applied, so a processor that needs to
  // fetch something per item can fetch it for all of them at once. Tells
  // whether states were missing. The server then sends them with the next.
  public onBatch:
    | ((
        items: SynchronizerMap[TInput['type']]['data'][],
        states?: NodeState[]
      ) => Promise<boolean>)
    | undefined;
  private lacksStates = false;
  public applyBatchSize = DEFAULT_APPLY_BATCH;
  // Returns the number of consecutive items committed, or zero to use
  // the ordinary per-item processor.
  public onApplyBatch:
    | ((
        items: SynchronizerMap[TInput['type']]['data'][],
        canContinue: () => boolean
      ) => Promise<number>)
    | undefined;

  constructor(
    workspace: WorkspaceService,
    input: TInput,
    cursorKey: string,
    processor: (data: SynchronizerMap[TInput['type']]['data']) => Promise<void>
  ) {
    this.workspace = workspace;
    this.connection = workspace.account.socket;
    this.input = input;
    this.baseCursorKey = cursorKey;
    this.cursorKey = cursorKey;
    this.id = this.documentId ? crypto.randomUUID() : this.generateId();
    this.processor = processor;

    this.eventLoop = new EventLoop(
      ms('1 minute'),
      ms('1 second'),
      this.ping.bind(this)
    );

    this.eventSubscriptionId = eventBus.subscribe((event) => {
      if (
        event.type === 'account.connection.message.received' &&
        event.accountId === this.workspace.account.id
      ) {
        this.handleMessage(event.message);
      } else if (
        event.type === 'account.connection.opened' &&
        event.accountId === this.workspace.account.id
      ) {
        this.clearRetryTimer();
        this.consecutiveFailures = 0;
        this.eventLoop.trigger();
      } else if (
        event.type === 'account.connection.closed' &&
        event.accountId === this.workspace.account.id
      ) {
        this.clearRetryTimer();
        this.eventLoop.stop();
        this.setCaughtUp(false);
      }
    });

    this.eventLoop.start();
  }

  private get documentId() {
    return isOpenDocumentInput(this.input) ? this.input.documentId : undefined;
  }

  public async init() {
    await this.loadCursor(this.requestedCursorKey());
    if (this.destroyed) return;
    this.initialRead = this.cursor === '0';
    this.initialized = true;
    this.initConsumer();
    this.eventLoop.start();
  }

  private ping() {
    if (!this.initialized) {
      return;
    }

    this.initConsumer();
  }

  private handleMessage(message: Message) {
    if (
      this.initialized &&
      !this.destroyed &&
      !this.loadingCursor &&
      this.cursorKey === this.requestedCursorKey() &&
      this.status !== 'processing' &&
      this.retryTimer === undefined &&
      message.type === 'synchronizer.output' &&
      message.id === this.id
    ) {
      this.processing = this.sync(message as SynchronizerOutputMessage<TInput>);
    }
  }

  private async sync(message: SynchronizerOutputMessage<TInput>) {
    this.status = 'processing';
    const previousCursor = this.cursor;
    let lastCursor: string | null = null;
    let failed = false;
    const scheduler = this.workspace.account.app.syncScheduler;

    try {
      if (this.onBatch && message.items.length > 0) {
        try {
          this.lacksStates = await this.onBatch(
            message.items.map((item) => item.data),
            message.states
          );
        } catch (error) {
          if (error instanceof SyncWaitError) {
            this.lacksStates = true;
            this.status = 'idle';
            if (this.destroyed) return;
            this.setCaughtUp(false);
            this.retryAfter(error.delay);
            return;
          }
          // A readahead only saves requests. If it fails the items still
          // apply, each fetching what it needs on its own.
          debug(`Error preparing batch: ${error}`);
        }
      }

      const canContinue = () =>
        !this.destroyed && this.cursorKey === this.requestedCursorKey();
      for (let index = 0; index < message.items.length; ) {
        if (!canContinue()) break;
        const item = message.items[index]!;
        if (BigInt(item.cursor) <= BigInt(lastCursor ?? this.cursor)) {
          index++;
          continue;
        }
        let applied = 0;
        if (this.onApplyBatch) {
          const batch = [item];
          for (const next of message.items.slice(
            index + 1,
            index + this.applyBatchSize
          )) {
            try {
              if (
                BigInt(next.cursor) <= BigInt(batch[batch.length - 1]!.cursor)
              )
                break;
            } catch {
              // Apply the valid prefix before the normal loop reports the
              // malformed cursor.
              break;
            }
            batch.push(next);
          }
          if (batch.length > 1) {
            applied = await this.onApplyBatch(
              batch.map(({ data }) => data),
              canContinue
            );
          }
        }
        if (!applied) {
          if (!canContinue()) break;
          await this.processor(item.data);
          applied = 1;
        }
        lastCursor = message.items[index + applied - 1]!.cursor;
        index += applied;
        const turn = scheduler?.afterUpdate(applied);
        if (turn) await turn;
      }
    } catch (error) {
      debug(`Error consuming items: ${error}`);
      console.warn(`Failed to apply ${this.input.type} synchronization.`);
      failed = true;
    }
    try {
      if (!this.destroyed && lastCursor !== null) {
        if (!this.documentId) await this.saveCursor(lastCursor);
        this.cursor = await this.fetchCursor();
      }
    } catch (error) {
      debug(`Error saving cursor: ${error}`);
      console.warn(
        `Failed to save ${this.input.type} synchronization progress.`
      );
      failed = true;
    } finally {
      this.status = 'idle';
    }
    if (this.destroyed) return;
    this.setCaughtUp(message.items.length === 0);
    if (this.cursor !== previousCursor) {
      this.consecutiveFailures = 0;
      this.clearBlockedNotification();
    }
    if (failed) {
      this.scheduleRetry();
    } else if (lastCursor === null) {
      // An empty batch means the server has nothing left: asking again at once
      // would be a loop. The minute ping is enough until an event wakes it.
      if (message.items.length > 0) this.eventLoop.trigger();
    } else {
      this.initConsumer();
    }
  }

  private scheduleRetry(): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.blockedNotification = true;
      // Each time, for a window that was opened since.
      eventBus.publish({
        type: 'sync.blocked',
        streamId: this.id,
        userId: this.workspace.userId,
        documentId: this.documentId,
      });
      this.retryAfter(BLOCKED_RETRY_DELAY);
      return;
    }

    this.retryAfter(1000 * 2 ** (this.consecutiveFailures - 1));
  }

  private retryAfter(delay: number): void {
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.initConsumer();
    }, delay);
  }

  private clearRetryTimer(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private clearBlockedNotification(): void {
    if (!this.blockedNotification) return;
    this.blockedNotification = false;
    eventBus.publish({ type: 'sync.blocked.cleared', streamId: this.id });
  }

  // True once a request came back with nothing left to read.
  public get caughtUp(): boolean {
    return this.drained;
  }

  private setCaughtUp(caughtUp: boolean): void {
    if (caughtUp === this.drained) return;
    if (caughtUp) this.initialRead = false;
    this.drained = caughtUp;
    this.onCaughtUpChange?.(caughtUp);
  }

  public defer(): void {
    this.deferred = true;
  }

  public resume(): void {
    if (!this.deferred) return;
    this.deferred = false;
    this.ping();
  }

  private initConsumer() {
    if (this.destroyed || this.deferred) return;
    if (this.status === 'processing' || this.retryTimer !== undefined) {
      return;
    }

    if (!this.connection.isConnected()) {
      return;
    }

    const requestedKey = this.requestedCursorKey();
    if (this.cursorKey !== requestedKey) {
      if (!this.loadingCursor) void this.changeCursorScope(requestedKey);
      return;
    }

    debug(`Initializing consumer for ${this.input.type}`);

    const message: SynchronizerInputMessage = {
      id: this.id,
      type: 'synchronizer.input',
      userId: this.workspace.userId,
      input: this.requestedInput(),
      cursor: this.cursor.toString(),
      ...((this.input.type === 'node.updates' ||
        this.input.type === 'node.archives') &&
      !this.drained
        ? { notifyCaughtUp: true as const }
        : {}),
      ...(this.lacksStates && { withStates: true as const }),
      chatEnabled: this.cursorKey === this.baseCursorKey,
    };

    const sent = this.connection.send(message);
    if (sent) {
      this.status = 'waiting';
    }
  }

  /** A server from before this app knows bodies by their older names only. */
  private requestedInput(): SynchronizerInput {
    if (!readsBlockText(this.input)) return this.input;
    const { server, takesBodies } = this.workspace.account.server;
    if (!takesBodies && server.state?.lastCheckedSuccessfullyAt)
      return {
        ...this.input,
        type: this.input.type.replace(/\.text$/, ''),
      } as SynchronizerInput;
    return this.input;
  }

  private requestedCursorKey(): string {
    return isChatScopedSync(this.input) && this.connection.chatEnabled === false
      ? `${this.baseCursorKey}.chat-disabled`
      : this.baseCursorKey;
  }

  private async changeCursorScope(key: string): Promise<void> {
    this.loadingCursor = true;
    try {
      await this.loadCursor(key);
    } catch (error) {
      debug(`Error loading cursor for ${this.input.type}: ${error}`);
      console.warn(
        `Failed to load ${this.input.type} synchronization progress.`
      );
      this.scheduleRetry();
      return;
    } finally {
      this.loadingCursor = false;
    }
    this.initConsumer();
  }

  private async loadCursor(key: string): Promise<void> {
    let cursor = await this.fetchCursor(key);
    if (key !== this.baseCursorKey && !this.documentId) {
      // The full stream already includes every visible item before its cursor.
      // The reverse is unsafe because the restricted stream skipped chat rows.
      const fullCursor = await this.fetchCursor(this.baseCursorKey);
      if (BigInt(fullCursor) > BigInt(cursor)) cursor = fullCursor;
    }
    if (this.destroyed) return;
    this.clearBlockedNotification();
    this.consecutiveFailures = 0;
    this.cursor = cursor;
    if (key !== this.cursorKey) this.setCaughtUp(false);
    this.cursorKey = key;
    this.id = this.generateId();
  }

  private async fetchCursor(key = this.cursorKey) {
    if (this.documentId) {
      const state = await this.workspace.database
        .selectFrom('document_states')
        .select(sql<string>`cast(revision as text)`.as('revision'))
        .where('id', '=', this.documentId)
        .executeTakeFirst();
      return state?.revision ?? '0';
    }

    const cursor = await this.workspace.database
      .selectFrom('cursors')
      .select(sql<string>`cast(value as text)`.as('value'))
      .where('key', '=', key)
      .executeTakeFirst();

    return cursor?.value ?? '0';
  }

  private async saveCursor(cursor: string) {
    await this.workspace.database
      .insertInto('cursors')
      .values({
        key: this.cursorKey,
        value: cursor,
        created_at: new Date().toISOString(),
      })
      .onConflict((eb) =>
        eb
          .column('key')
          .doUpdateSet({ value: cursor, updated_at: new Date().toISOString() })
          .where('cursors.value', '<', cursor)
      )
      .execute();
  }

  public destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.documentId) {
      this.connection.send({
        type: 'synchronizer.cancel',
        id: this.id,
        userId: this.workspace.userId,
      });
    }
    this.clearRetryTimer();
    this.clearBlockedNotification();
    this.eventLoop.stop();
    eventBus.unsubscribe(this.eventSubscriptionId);
  }

  public async close() {
    this.destroy();
    await this.processing;
  }

  public async delete() {
    this.destroy();
    await this.processing;

    await this.workspace.database
      .deleteFrom('cursors')
      .where('key', 'in', [
        this.baseCursorKey,
        `${this.baseCursorKey}.chat-disabled`,
      ])
      .execute();
  }

  private generateId() {
    return sha256(
      JSON.stringify({
        userId: this.workspace.userId,
        input: this.input,
        cursorKey: this.cursorKey,
      })
    );
  }
}
