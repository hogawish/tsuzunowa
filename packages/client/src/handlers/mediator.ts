import { isEqual } from 'lodash-es';

import {
  buildMutationHandlerMap,
  MutationHandlerMap,
} from '@colanode/client/handlers/mutations';
import {
  buildQueryHandlerMap,
  QueryHandlerMap,
} from '@colanode/client/handlers/queries';
import { eventBus } from '@colanode/client/lib/event-bus';
import {
  MutationHandler,
  QueryHandler,
  SubscribedQuery,
} from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  MutationInput,
  MutationResult,
} from '@colanode/client/mutations';
import { QueryInput, QueryMap } from '@colanode/client/queries';
import { AppService } from '@colanode/client/services/app-service';
import { Event } from '@colanode/client/types/events';
import { createDebugger } from '@colanode/core';

const debug = createDebugger('desktop:mediator');

export class Mediator {
  private readonly app: AppService;
  private readonly queryHandlerMap: QueryHandlerMap;
  private readonly mutationHandlerMap: MutationHandlerMap;

  private readonly subscribedQueries: Map<string, SubscribedQuery<QueryInput>> =
    new Map();

  private readonly pendingQueries = new Map<
    string,
    {
      input: QueryInput;
      windows: Set<string>;
      result: Promise<unknown>;
    }
  >();

  private readonly eventsQueue: Event[] = [];
  private readonly queriesNeedingRefresh = new WeakSet<
    SubscribedQuery<QueryInput>
  >();
  private isProcessingEvents = false;

  constructor(app: AppService) {
    this.app = app;
    this.queryHandlerMap = buildQueryHandlerMap(app);
    this.mutationHandlerMap = buildMutationHandlerMap(app);

    eventBus.subscribe((event: Event) => {
      if (event.type === 'query.result.updated') {
        return;
      }

      this.eventsQueue.push(event);
      void this.processEventsQueue();
    });
  }

  public async executeQuery<T extends QueryInput>(
    input: T
  ): Promise<QueryMap[T['type']]['output']> {
    debug(`Executing query: ${input.type}`);

    const handler = this.queryHandlerMap[
      input.type
    ] as unknown as QueryHandler<T>;

    if (!handler) {
      throw new Error(`No handler found for query type: ${input.type}`);
    }

    const result = await handler.handleQuery(input);
    return result;
  }

  public async executeQueryAndSubscribe<T extends QueryInput>(
    key: string,
    windowId: string,
    input: T
  ): Promise<QueryMap[T['type']]['output']> {
    debug(`Executing query and subscribing: ${input.type}`);

    const subscribedQuery = this.subscribedQueries.get(key);
    if (subscribedQuery) {
      subscribedQuery.windowIds.add(windowId);
      return subscribedQuery.result;
    }

    const handler = this.queryHandlerMap[
      input.type
    ] as unknown as QueryHandler<T>;
    if (!handler) {
      throw new Error(`No handler found for query type: ${input.type}`);
    }

    const pending = this.pendingQueries.get(key);
    if (pending) {
      pending.windows.add(windowId);
      return pending.result as Promise<QueryMap[T['type']]['output']>;
    }

    const windows = new Set([windowId]);
    const result = handler
      .handleQuery(input)
      .then((output) => {
        if (this.pendingQueries.get(key)?.windows === windows && windows.size) {
          this.subscribedQueries.set(key, {
            input,
            result: output,
            windowIds: windows,
          });
          if (input.type === 'document.state.get') {
            this.app
              .getWorkspace(input.userId)
              ?.synchronizer.openDocument(input.documentId)
              .catch((error) => debug('Could not open document stream', error));
          }
        }
        return output;
      })
      .finally(() => {
        if (this.pendingQueries.get(key)?.windows === windows)
          this.pendingQueries.delete(key);
      });
    this.pendingQueries.set(key, { input, windows, result });
    return result;
  }

  /** Whether any tab shows this attachment, or is about to. */
  public isFileOpen(userId: string, fileId: string): boolean {
    for (const queries of [this.subscribedQueries, this.pendingQueries]) {
      for (const { input } of queries.values()) {
        if (
          input.type === 'local.file.get' &&
          input.userId === userId &&
          input.fileId === fileId
        )
          return true;
      }
    }
    return false;
  }

  public unsubscribeQuery(key: string, windowId: string) {
    debug(`Unsubscribing query: ${key}`);

    const subscribedQuery = this.subscribedQueries.get(key);
    if (!subscribedQuery) {
      const pending = this.pendingQueries.get(key);
      pending?.windows.delete(windowId);
      if (!pending?.windows.size) this.pendingQueries.delete(key);
      return;
    }

    subscribedQuery.windowIds.delete(windowId);
    if (subscribedQuery.windowIds.size === 0) {
      this.subscribedQueries.delete(key);
      const { input } = subscribedQuery;
      if (input.type === 'document.state.get') {
        this.app
          .getWorkspace(input.userId)
          ?.synchronizer.closeDocument(input.documentId)
          .catch((error) => debug('Could not close document stream', error));
      }
    }
  }

  public unsubscribeWindow(windowId: string) {
    for (const key of this.pendingQueries.keys())
      this.unsubscribeQuery(key, windowId);
    for (const key of this.subscribedQueries.keys())
      this.unsubscribeQuery(key, windowId);
  }

  public clearSubscriptions() {
    for (const [key, query] of this.subscribedQueries) {
      for (const windowId of query.windowIds)
        this.unsubscribeQuery(key, windowId);
    }
    this.pendingQueries.clear();
  }

  private async processEventsQueue() {
    if (this.isProcessingEvents) return;

    this.isProcessingEvents = true;
    try {
      while (this.eventsQueue.length > 0) {
        const events = this.eventsQueue.splice(0);
        await this.refreshSubscriptions(events);
      }
    } catch {
      console.warn('Could not dispatch subscription updates.');
    } finally {
      this.isProcessingEvents = false;
      if (this.eventsQueue.length > 0) void this.processEventsQueue();
    }
  }

  private async refreshSubscriptions(events: Event[]) {
    for (const [id, query] of this.subscribedQueries) {
      const handler = this.queryHandlerMap[query.input.type] as QueryHandler<
        typeof query.input
      >;

      type QueryOutput = QueryMap[(typeof query.input)['type']]['output'];
      let result: QueryOutput = query.result;
      const needsRefresh = this.queriesNeedingRefresh.has(query);
      if (!needsRefresh) {
        try {
          for (const event of events) {
            const change = await handler.checkForChanges(
              event,
              query.input,
              result
            );
            if (change.hasChanges) result = change.result as QueryOutput;
          }
        } catch {
          debug(`Subscription change check failed for ${query.input.type}`);
          this.queriesNeedingRefresh.add(query);
        }
      }

      if (this.subscribedQueries.get(id) !== query) continue;
      if (this.queriesNeedingRefresh.has(query)) {
        try {
          result = await handler.handleQuery(query.input);
          this.queriesNeedingRefresh.delete(query);
        } catch {
          if (!needsRefresh)
            console.warn(
              `Could not refresh a ${query.input.type} subscription.`
            );
          continue;
        }
      }

      if (
        this.subscribedQueries.get(id) !== query ||
        isEqual(result, query.result)
      ) {
        continue;
      }

      this.subscribedQueries.set(id, {
        input: query.input,
        result,
        windowIds: query.windowIds,
      });
      eventBus.publish({
        type: 'query.result.updated',
        id,
        result,
      });
    }
  }

  public async executeMutation<T extends MutationInput>(
    input: T
  ): Promise<MutationResult<T>> {
    const handler = this.mutationHandlerMap[
      input.type
    ] as unknown as MutationHandler<T>;

    debug(`Executing mutation: ${input.type}`);

    try {
      if (!handler) {
        throw new Error(`No handler found for mutation type: ${input.type}`);
      }

      const output = await handler.handleMutation(input);
      return { success: true, output };
    } catch (error) {
      debug(`Error executing mutation: ${input.type}`, error);
      if (error instanceof MutationError) {
        return {
          success: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.retryAfter !== undefined && {
              retryAfter: error.retryAfter,
            }),
          },
        };
      }

      return {
        success: false,
        error: {
          code: MutationErrorCode.Unknown,
          message: 'Something went wrong trying to execute the mutation.',
        },
      };
    }
  }
}
