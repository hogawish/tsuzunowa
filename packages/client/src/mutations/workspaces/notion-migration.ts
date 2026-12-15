import type {
  NotionConnection,
  NotionPreviewInput,
  MigrationRun,
  MigrationEntry,
} from '@colanode/core';

export type NotionMigrationInput = {
  type: 'notion.migration';
  userId: string;
} & (
  | { action: 'connections' }
  | { action: 'connection.create'; name: string; token: string }
  | {
      action: 'connection.update';
      connectionId: string;
      enabled?: boolean;
      name?: string;
      token?: string;
    }
  | { action: 'connection.delete'; connectionId: string }
  | { action: 'preview'; input: NotionPreviewInput }
  | {
      action: 'source';
      databaseId: string;
      connectionId: string;
      source: string;
    }
  | { action: 'runs'; databaseId?: string; after?: string }
  | {
      action: 'run';
      runId: string;
      kind?: 'operation' | 'binding' | 'difference' | 'zip-binding';
      after?: string;
    }
  | { action: 'apply'; runId: string; planHash: string }
  | { action: 'pause' | 'resume' | 'delete' | 'report'; runId: string }
  | {
      action: 'zip-records';
      databaseId: string;
      runId?: string;
      entries: {
        key: string;
        sourceId: string | null;
        destinationId: string;
        sourcePath: string;
        kind: 'record' | 'database';
      }[];
    }
  | {
      action: 'zip-log.schedule';
      databaseId: string;
      runId: string;
      entries: {
        key: string;
        sourceId: string | null;
        destinationId: string;
        sourcePath: string;
        kind: 'record' | 'database';
      }[];
    }
);
export type NotionMigrationOutput = {
  connections?: NotionConnection[];
  configured?: boolean;
  id?: string;
  runs?: MigrationRun[];
  run?: MigrationRun;
  entries?: MigrationEntry[];
  counts?: { kind: string; state: string; count: string }[];
  nextCursor?: string | null;
  reportUrl?: string;
  dataSourceId?: string;
  sources?: { id: string; name: string }[];
  properties?: { id: string; name: string; type: string }[];
};
declare module '@colanode/client/mutations' {
  interface MutationMap {
    'notion.migration': {
      input: NotionMigrationInput;
      output: NotionMigrationOutput;
    };
  }
}
