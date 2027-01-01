import type { JobHandler, JobOutput } from '@colanode/client/jobs';
import type { NotionMigrationInput } from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
import { LIBRARY_DOMAIN } from '@colanode/client/types/servers';

// Omit the mutation discriminator before making this a durable client job.
export type NotionZipLogInput = Omit<
  Extract<NotionMigrationInput, { action: 'zip-records' }>,
  'type'
> & { type: 'notion.zip-log' };
declare module '@colanode/client/jobs' {
  interface JobMap {
    'notion.zip-log': { input: NotionZipLogInput };
  }
}

export class NotionZipLogHandler implements JobHandler<NotionZipLogInput> {
  constructor(private readonly app: AppService) {}
  readonly concurrency = {
    limit: 1,
    key: (input: NotionZipLogInput) =>
      `notion.zip-log.${input.userId}.${input.databaseId}`,
  };
  async handleJob(input: NotionZipLogInput): Promise<JobOutput> {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace) return { type: 'cancel' };
    // A library has no server to keep the record, now or later.
    if (workspace.account.server.domain === LIBRARY_DOMAIN)
      return { type: 'cancel' };
    try {
      await workspace.account.client.post(
        `v1/workspaces/${workspace.workspaceId}/notion-migrations/zip-records`,
        {
          json: {
            databaseId: input.databaseId,
            runId: input.runId,
            entries: input.entries,
          },
          retry: 0,
        }
      );
      return { type: 'success' };
    } catch (cause) {
      const status = (cause as { response?: { status: number } }).response
        ?.status;
      return status && [401, 403, 410].includes(status)
        ? { type: 'cancel' }
        : { type: 'retry', delay: 30000 };
    }
  }
}
