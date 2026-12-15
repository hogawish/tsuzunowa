import type { JobHandler } from '@colanode/server/jobs';
import { executeNotionMigration } from '@colanode/server/lib/notion-migrations';

type Input = { type: 'notion.migration'; runId: string };
declare module '@colanode/server/jobs' {
  interface JobMap {
    'notion.migration': { input: Input };
  }
}
export const notionMigrationHandler: JobHandler<Input> = async ({ runId }) =>
  executeNotionMigration(runId);
