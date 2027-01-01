import * as Comlink from 'comlink';

import { getRepeat, nameCreated } from '@colanode/client/lib/repeat-change';
import {
  MutationErrorCode,
  type MutationInput,
  type MutationResult,
} from '@colanode/client/mutations';
import type { QueryInput } from '@colanode/client/queries';
import type { AppInitOutput, Event, TempFile } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import {
  unknownChange,
  workerDeadline,
  type ColanodeWorkerApi,
} from '@colanode/web/lib/types';
const readTimeout = 30_000;
const resumeNoticeDelay = 3_000;
// With the time each waits for an answer, about two minutes.
const timesAskedAgain = 4;

type Status = 'connecting' | 'ready' | 'failed';

type Session = {
  worker: Worker;
  api: ColanodeWorkerApi;
  controller: AbortController;
  windowId?: string;
  output?: AppInitOutput;
  /** Ended because the browser froze the page, not because it failed. */
  suspended?: boolean;
};

type Subscription = {
  input: QueryInput;
  started: boolean;
};

export class LocalDatabaseConnection {
  private session?: Session;
  private connecting?: Promise<AppInitOutput>;
  private unavailable = false;
  private waitingForOwner = false;
  private opened = false;
  /** Settles when the page runs again. There is none while it runs. */
  private frozen?: { ended: Promise<void>; end: () => void };
  private missedEvents?: BroadcastChannel;
  private readonly subscriptions = new Map<string, Subscription>();

  constructor(
    private readonly createWorker: () => Worker,
    private readonly publish: (event: Event) => void,
    private readonly notify: (status: Status) => void
  ) {}

  public connect(): Promise<AppInitOutput> {
    if (this.connecting) return this.connecting;
    if (this.unavailable)
      return Promise.reject(new Error('The local database is unavailable.'));
    if (this.session?.output) return Promise.resolve(this.session.output);
    this.connecting = this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  public retry(): Promise<AppInitOutput> {
    this.unavailable = false;
    if (this.connecting) return this.connecting;
    const session = this.session;
    if (!session?.output || !this.waitingForOwner) return this.connect();

    // Recheck the existing connection. Closing or stealing an owner's
    // lock merely because a reader is slow risks interrupting a write.
    this.notify('connecting');
    this.connecting = this.request(session, () => session.api.init())
      .then((output) => {
        if (output !== 'success')
          throw new Error('The local database could not open.');
        this.waitingForOwner = false;
        this.notify('ready');
        this.restoreSubscriptions(session);
        return output;
      })
      .catch((error) => {
        if (this.session === session) this.notify('failed');
        throw error;
      })
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  /**
   * Lets go of the database before the browser stops this page. A stopped
   * worker would keep the lock, or be given it, and every other tab would wait
   * for it. What was being written ends as it does when a tab is closed.
   */
  public suspend() {
    if (this.frozen) return;
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    this.frozen = { ended, end };
    const { session } = this;
    if (session) {
      session.suspended = true;
      this.retire(session);
    }
    // After the word that this tab lets go: a message to this page makes the
    // browser drop it, if it was keeping it for the back button.
    this.collectMissedEvents();
  }

  public resume() {
    if (!this.frozen) return;
    this.frozen.end();
    this.frozen = undefined;
    if (this.opened && !this.unavailable) void this.connect().catch(() => {});
  }

  /**
   * Lists on screen only learn of changes from events. The browser keeps those
   * of the other tabs for this page until it runs again.
   */
  private collectMissedEvents() {
    if (this.missedEvents || !this.opened) return;
    this.missedEvents = new BroadcastChannel('colanode');
    this.missedEvents.onmessage = ({ data }) => {
      if (data?.type === 'event') this.publish(data.event);
    };
  }

  private async open(): Promise<AppInitOutput> {
    // Coming back to a tab mostly takes a moment, which needs no notice.
    let notice: ReturnType<typeof setTimeout> | undefined;
    if (this.missedEvents)
      notice = setTimeout(() => this.notify('connecting'), resumeNoticeDelay);
    else this.notify('connecting');
    try {
      return await this.openSession();
    } finally {
      clearTimeout(notice);
      this.missedEvents?.close();
      this.missedEvents = undefined;
    }
  }

  private async openSession(): Promise<AppInitOutput> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let session: Session | undefined;
      try {
        if (attempt)
          await new Promise((resolve) =>
            setTimeout(resolve, 500 * 2 ** (attempt - 1))
          );
        while (this.frozen) await this.frozen.ended;
        session = this.createSession();
        session.windowId = await this.request(session, () =>
          session!.api.getWindowId()
        );
        const output = await this.request(session, () => session!.api.init());
        if (output === 'error' || (this.opened && output === 'reset'))
          throw new Error('The local database could not open.');
        await this.request(session, () =>
          session!.api.subscribe(
            Comlink.proxy((event) => {
              if (this.session === session) this.publish(event);
            })
          )
        );
        session.output = output;
        if (output === 'success') {
          this.opened = true;
          this.restoreSubscriptions(session);
        }
        this.waitingForOwner = false;
        this.notify('ready');
        return output;
      } catch {
        if (session?.suspended) attempt = -1;
        else if (session) this.retire(session);
      }
    }
    this.unavailable = true;
    this.notify('failed');
    throw new Error('The local database is unavailable.');
  }

  private createSession(): Session {
    const worker = this.createWorker();
    const session: Session = {
      worker,
      api: Comlink.wrap<ColanodeWorkerApi>(
        worker
      ) as unknown as ColanodeWorkerApi,
      controller: new AbortController(),
    };
    this.session = session;
    const failed = () => {
      if (this.session !== session) return;
      this.retire(session);
      if (session.output) void this.connect().catch(() => {});
    };
    worker.addEventListener('error', failed);
    worker.addEventListener('messageerror', failed);
    worker.addEventListener('message', (event) => {
      if (event.data?.type === 'local_database_worker_failed') failed();
    });
    return session;
  }

  private retire(session: Session) {
    if (this.session === session) this.session = undefined;
    this.closeWindow(session);
    session.controller.abort();
    session.worker.terminate();
  }

  private closeWindow(session: Session) {
    if (!session.windowId) return;
    const broadcast = new BroadcastChannel('colanode');
    broadcast.postMessage({
      type: 'window.closed',
      windowId: session.windowId,
    });
    broadcast.close();
  }

  public close() {
    if (this.session) this.closeWindow(this.session);
  }

  private async recoverIfOwnerMissing(session: Session) {
    try {
      const { held, pending } = await navigator.locks.query();
      if (this.session !== session || !session.output) return;
      if (
        [...(held ?? []), ...(pending ?? [])].some(
          ({ name }) => name === 'colanode'
        )
      )
        return;
      this.retire(session);
      void this.connect().catch(() => {});
    } catch {
      // Keep the read deadline when lock inspection is unavailable.
    }
  }

  private markReadTimeout(session: Session, write: boolean) {
    if (
      !write &&
      this.session === session &&
      session.output &&
      !this.waitingForOwner
    ) {
      this.waitingForOwner = true;
      this.notify('failed');
    }
    void this.recoverIfOwnerMissing(session);
  }

  private request<T>(
    session: Session,
    execute: () => Promise<T>,
    write = false
  ): Promise<T> {
    const signal = session.controller.signal;
    const stopped = () =>
      new Error(
        write ? unknownChange : 'The local database connection changed.'
      );
    if (signal.aborted) return Promise.reject(stopped());

    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        cleanup();
        reject(stopped());
      };
      const timer = setTimeout(() => {
        const error = new Error(
          write ? unknownChange : 'The local database did not respond.'
        );
        error.name = workerDeadline;
        cleanup();
        reject(error);
        this.markReadTimeout(session, write);
      }, readTimeout);
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      signal.addEventListener('abort', abort, { once: true });
      void Promise.resolve()
        .then(() => {
          if (signal.aborted) throw stopped();
          return execute();
        })
        .then(
          (output) => {
            cleanup();
            if (this.session === session) resolve(output);
            else reject(stopped());
          },
          (error: unknown) => {
            cleanup();
            if (error instanceof Error && error.name === workerDeadline) {
              this.markReadTimeout(session, write);
            }
            reject(error);
          }
        );
    });
  }

  /**
   * Makes a change. Cut off because the page was stopped, or left without an
   * answer, it is asked for again under the same id, and made once.
   */
  public async change<T extends MutationInput>(
    asked: T
  ): Promise<MutationResult<T>> {
    const input = nameCreated(asked);
    const id = generateId(IdType.Mutation);
    const askedAt = new Date().toISOString();
    try {
      return await this.call(
        (api, repeated) =>
          api.executeMutation(input, { id, repeated, askedAt }),
        true,
        true,
        getRepeat(input) === 'never' ? 0 : timesAskedAgain
      );
    } catch (error) {
      // Its caller knows how to say what the server refused, and this as well.
      if (
        getRepeat(input) === 'never' &&
        error instanceof Error &&
        error.message === unknownChange
      )
        return {
          success: false,
          error: { code: MutationErrorCode.Unknown, message: unknownChange },
        };
      throw error;
    }
  }

  public saveTempFile(file: File): Promise<TempFile> {
    const id = generateId(IdType.TempFile);
    return this.call((api) => api.saveTempFile(file, id), true, true);
  }

  public async call<T>(
    execute: (api: ColanodeWorkerApi, repeated: boolean) => Promise<T>,
    write = false,
    canRepeat = !write,
    /** How often to ask again when there was no answer. */
    repeats = 0
  ): Promise<T> {
    let repeated = false;
    let left = repeats;
    for (;;) {
      await this.connect();
      const session = this.session;
      if (!session) {
        if (this.frozen || this.connecting) continue;
        throw new Error('The local database is unavailable.');
      }
      try {
        return await this.request(
          session,
          () => execute(session.api, repeated),
          write
        );
      } catch (error) {
        // A write may have been made, so not every one can be repeated.
        if (!canRepeat) throw error;
        if (!session.suspended) {
          const isUnanswered =
            error instanceof Error && error.message === unknownChange;
          if (!isUnanswered || left === 0) throw error;
          left--;
        }
        repeated = true;
      }
    }
  }

  public subscribe<T extends QueryInput>(key: string, input: T) {
    const subscription = { input, started: false };
    this.subscriptions.set(key, subscription);
    return this.call((api) => {
      if (this.subscriptions.get(key) !== subscription)
        throw new Error('The local subscription was cancelled.');
      subscription.started = true;
      return api.executeQueryAndSubscribe(key, input);
    });
  }

  public unsubscribe(key: string) {
    this.subscriptions.delete(key);
    const session = this.session;
    if (!session?.output) return Promise.resolve();
    return this.request(session, () => session.api.unsubscribeQuery(key));
  }

  private restoreSubscriptions(session: Session) {
    for (const [key, subscription] of this.subscriptions) {
      if (!subscription.started) continue;
      void this.request(session, () => {
        if (this.subscriptions.get(key) !== subscription)
          throw new Error('The local subscription was cancelled.');
        return session.api.executeQueryAndSubscribe(key, subscription.input);
      }).then(
        (result) => {
          if (
            this.session === session &&
            this.subscriptions.get(key) === subscription
          ) {
            this.publish({ type: 'query.result.updated', id: key, result });
          } else if (this.session === session && !this.subscriptions.has(key)) {
            void this.unsubscribe(key).catch(() => {});
          }
        },
        () => {}
      );
    }
  }
}
