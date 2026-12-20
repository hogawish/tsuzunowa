import type {
  NotionConnection,
  NotionPreviewInput,
  MigrationRun,
  MigrationEntry,
  NotionSyncSettings,
  NotionSyncTarget,
} from '@colanode/core';

export type NotionMigrationInput = {
  type: 'notion.migration';
  userId: string;
} & (
  | { action: 'connections' }
  | { action: 'sync.settings' }
  | { action: 'sync.settings.update'; settings: NotionSyncSettings }
  | { action: 'sync.target'; databaseId: string }
  | { action: 'sync.targets'; after?: string }
  | { action: 'sync.storage'; databaseId: string }
  | { action: 'sync.link'; runId: string; confirmSourceDelegation: true }
  | { action: 'sync.revoke'; databaseId: string }
  | { action: 'connection.revalidate'; connectionId: string }
  | {
      action: 'sync.policy';
      databaseId: string;
      policy: 'on' | 'off' | 'inherit';
    }
  | { action: 'sync.run'; databaseId: string; dryRun: boolean }
  | { action: 'sync.unlink'; databaseId: string }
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
  | {
      action: 'runs';
      databaseId?: string;
      after?: string;
      completedEnrich?: boolean;
    }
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
  target?: NotionSyncTarget | null;
  targets?: NotionSyncTarget[];
  storage?: { rows: number; bytes: number };
  settings?: NotionSyncSettings;
  enabled?: boolean;
  intervalSeconds?: number;
  runId?: string | null;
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
