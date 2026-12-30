import { EventBus } from '@colanode/client/lib';
import { MutationInput, MutationResult } from '@colanode/client/mutations';
import { QueryInput, QueryMap } from '@colanode/client/queries';
import { AppInitOutput, Event, TempFile } from '@colanode/client/types';
import { ColanodeWindowApi } from '@colanode/ui';
import type { WorkerSnapshot } from '@colanode/web/lib/sync-metrics';

export const workerDeadline = 'LocalDatabaseDeadline';

export interface ColanodeWorkerApi {
  readSyncMetrics(): Promise<WorkerSnapshot>;
  init: () => Promise<AppInitOutput>;
  getWindowId: () => Promise<string>;
  reset: () => Promise<void>;
  executeMutation: <T extends MutationInput>(
    input: T
  ) => Promise<MutationResult<T>>;
  executeQuery: <T extends QueryInput>(
    input: T
  ) => Promise<QueryMap[T['type']]['output']>;
  executeQueryAndSubscribe: <T extends QueryInput>(
    key: string,
    input: T
  ) => Promise<QueryMap[T['type']]['output']>;
  unsubscribeQuery: (key: string) => Promise<void>;
  subscribe: (callback: (event: Event) => void) => Promise<string>;
  unsubscribe: (subscriptionId: string) => Promise<void>;
  publish: (event: Event) => void;
  saveTempFile: (file: File) => Promise<TempFile>;
}

declare global {
  interface Window {
    colanode: ColanodeWindowApi;
    eventBus: EventBus;
  }
}

export type BroadcastInitMessage = {
  type: 'init';
};

export type BroadcastInitResultMessage = {
  type: 'init_result';
  leaderId?: string;
  result: AppInitOutput;
};

export type BroadcastMutationMessage = {
  type: 'mutation';
  leaderId?: string;
  mutationId: string;
  input: MutationInput;
};

export type BroadcastMutationResultMessage = {
  type: 'mutation_result';
  leaderId?: string;
  mutationId: string;
  result: MutationResult<MutationInput>;
};

export type BroadcastQueryMessage = {
  type: 'query';
  leaderId?: string;
  queryId: string;
  input: QueryInput;
};

export type BroadcastQueryResultMessage = {
  type: 'query_result';
  leaderId?: string;
  queryId: string;
  result: QueryMap[QueryInput['type']]['output'];
};

export type BroadcastQueryAndSubscribeMessage = {
  type: 'query_and_subscribe';
  leaderId?: string;
  queryId: string;
  key: string;
  windowId: string;
  input: QueryInput;
};

export type BroadcastQueryAndSubscribeResultMessage = {
  type: 'query_and_subscribe_result';
  leaderId?: string;
  key: string;
  windowId: string;
  queryId: string;
  result: QueryMap[QueryInput['type']]['output'];
};

export type BroadcastQueryUnsubscribeMessage = {
  type: 'query_unsubscribe';
  key: string;
  windowId: string;
};

export type BroadcastEventMessage = {
  type: 'event';
  windowId: string;
  event: Event;
};

export type BroadcastMessage =
  | BroadcastInitMessage
  | BroadcastInitResultMessage
  | BroadcastMutationMessage
  | BroadcastMutationResultMessage
  | BroadcastQueryMessage
  | BroadcastQueryResultMessage
  | BroadcastQueryAndSubscribeMessage
  | BroadcastQueryAndSubscribeResultMessage
  | BroadcastQueryUnsubscribeMessage
  | BroadcastEventMessage
  | { type: 'owner.handoff.request'; leaderId: string; requesterId: string }
  | { type: 'request_error'; requestId: string; leaderId: string }
  | { type: 'window.closed'; windowId: string };

export type PendingInit = {
  type: 'init';
  resolve: (result: AppInitOutput) => void;
  reject: (error: Error) => void;
};

export type PendingQuery = {
  type: 'query';
  queryId: string;
  input: QueryInput;
  resolve: (result: QueryMap[QueryInput['type']]['output']) => void;
  reject: (error: Error) => void;
};

export type PendingQueryAndSubscribe = {
  type: 'query_and_subscribe';
  queryId: string;
  key: string;
  windowId: string;
  input: QueryInput;
  resolve: (result: QueryMap[QueryInput['type']]['output']) => void;
  reject: (error: Error) => void;
};

export type PendingMutation = {
  type: 'mutation';
  mutationId: string;
  input: MutationInput;
  /** Nobody was there to make this change, so it is certain that nobody did. */
  unsent?: boolean;
  resolve: (result: MutationResult<MutationInput>) => void;
  reject: (error: Error) => void;
};

export type PendingPromise =
  | PendingInit
  | PendingQuery
  | PendingQueryAndSubscribe
  | PendingMutation;
