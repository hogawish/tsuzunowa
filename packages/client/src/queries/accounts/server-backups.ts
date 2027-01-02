import type { BackupStatus } from '@colanode/core';

export type ServerBackupsQueryInput = {
  type: 'server.backups';
  accountId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'server.backups': { input: ServerBackupsQueryInput; output: BackupStatus };
  }
}
