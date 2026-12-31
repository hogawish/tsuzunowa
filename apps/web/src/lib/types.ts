import { EventBus } from '@colanode/client/lib';
import { MutationInput, MutationResult } from '@colanode/client/mutations';
import { QueryInput, QueryMap } from '@colanode/client/queries';
import { AppInitOutput, Event, TempFile } from '@colanode/client/types';
import { ColanodeWindowApi } from '@colanode/ui';
import type { WorkerSnapshot } from '@colanode/web/lib/sync-metrics';

export const workerDeadline = 'LocalDatabaseDeadline';

/** One request for a change, however often it is sent. */
export type ChangeRequest = {
  id: string;
  /** Sent before, without an answer. */
  repeated?: boolean;
  /** When it was first asked for, which stays the same when it is repeated. */
  askedAt?: string;
};

export const unknownChange =
  'The result of this change is unknown. Check the data before trying again.';

export interface ColanodeWorkerApi {
  readSyncMetrics(): Promise<WorkerSnapshot>;
  init: () => Promise<AppInitOutput>;
  getWindowId: () => Promise<string>;
  reset: () => Promise<void>;
  executeMutation: <T extends MutationInput>(
    input: T,
    request?: ChangeRequest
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
  /** The same id again writes the same file again. */
  saveTempFile: (file: File, id?: string) => Promise<TempFile>;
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
  /** Sent before, without an answer. */
  repeated?: boolean;
  askedAt?: string;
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
  | {
      type: 'request_error';
      requestId: string;
      leaderId: string;
      /** Whether a change was made is not known. */
      isUnknown?: boolean;
    }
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
  /** Waits for the next owner. */
  unsent?: boolean;
  /** An owner that is gone had it, and may have made it. */
  repeated?: boolean;
  askedAt?: string;
  resolve: (result: MutationResult<MutationInput>) => void;
  reject: (error: Error) => void;
};

export type PendingPromise =
  PendingInit | PendingQuery | PendingQueryAndSubscribe | PendingMutation;
