import type { JobHandler } from '@colanode/server/jobs';
import { scanPageOperations } from '@colanode/server/lib/notion-page-transfer';
type Input = { type: 'notion.page.scan' };
declare module '@colanode/server/jobs' {
  interface JobMap {
    'notion.page.scan': { input: Input };
  }
}
export const notionPageScanHandler: JobHandler<Input> = async () => {
  await scanPageOperations();
};
