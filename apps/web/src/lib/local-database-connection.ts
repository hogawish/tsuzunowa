import * as Comlink from 'comlink';

import type { QueryInput } from '@colanode/client/queries';
import type { AppInitOutput, Event } from '@colanode/client/types';
import {
  workerDeadline,
  type ColanodeWorkerApi,
} from '@colanode/web/lib/types';
const readTimeout = 30_000;
const unknownChange =
  'The result of this change is unknown. Check the data before trying again.';

type Status = 'connecting' | 'ready' | 'failed';

type Session = {
  worker: Worker;
  api: ColanodeWorkerApi;
  controller: AbortController;
  windowId?: string;
  output?: AppInitOutput;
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

  private async open(): Promise<AppInitOutput> {
    this.notify('connecting');
    for (let attempt = 0; attempt < 3; attempt++) {
      let session: Session | undefined;
      try {
        if (attempt)
          await new Promise((resolve) =>
            setTimeout(resolve, 500 * 2 ** (attempt - 1))
          );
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
        if (session) this.retire(session);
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

  public async call<T>(
    execute: (api: ColanodeWorkerApi) => Promise<T>,
    write = false
  ): Promise<T> {
    await this.connect();
    const session = this.session;
    if (!session) throw new Error('The local database is unavailable.');
    return this.request(session, () => execute(session.api), write);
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
