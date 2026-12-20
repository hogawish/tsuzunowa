import type { JobHandler } from '@colanode/server/jobs';
import { executeNotionSync } from '@colanode/server/lib/notion-sync';
import { scanDueSyncTargets } from '@colanode/server/lib/notion-sync-targets';

type Input =
  | { type: 'notion.sync'; runId: string }
  | { type: 'notion.sync.scan' };
declare module '@colanode/server/jobs' {
  interface JobMap {
    'notion.sync': { input: Extract<Input, { type: 'notion.sync' }> };
    'notion.sync.scan': { input: Extract<Input, { type: 'notion.sync.scan' }> };
  }
}
export const notionSyncHandler: JobHandler<Input> = async (input) => {
  if (input.type === 'notion.sync') await executeNotionSync(input.runId);
  else await scanDueSyncTargets();
};
