// import { assistantRespondHandler } from '@colanode/server/jobs/assistant-response';
import { bodySearchRefreshHandler } from '@colanode/server/jobs/body-search-refresh';
import { cleanupHandler } from '@colanode/server/jobs/cleanup';
// import { documentEmbedHandler } from '@colanode/server/jobs/document-embed';
// import { documentEmbedScanHandler } from '@colanode/server/jobs/document-embed-scan';
import { documentUpdatesMergeHandler } from '@colanode/server/jobs/document-updates-merge';
import { emailPasswordResetSendHandler } from '@colanode/server/jobs/email-password-reset-sent';
import { emailVerifySendHandler } from '@colanode/server/jobs/email-verify-send';
import { emailWorkspaceInvitationSendHandler } from '@colanode/server/jobs/email-workspace-invitation-send';
import { fieldChangeHandler } from '@colanode/server/jobs/field-change';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { nodeCleanScanHandler } from '@colanode/server/jobs/node-clean-scan';
import { nodeUpdatesMergeHandler } from '@colanode/server/jobs/node-updates-merge';
import { notionMigrationHandler } from '@colanode/server/jobs/notion-migration';
import { notionPageScanHandler } from '@colanode/server/jobs/notion-page-transfer';
import { notionSyncHandler } from '@colanode/server/jobs/notion-sync';
// import { nodeEmbedHandler } from '@colanode/server/jobs/node-embed';
// import { nodeEmbedScanHandler } from '@colanode/server/jobs/node-embed-scan';
import { workspaceCleanHandler } from '@colanode/server/jobs/workspace-clean';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface JobMap {}

export type JobInput = JobMap[keyof JobMap]['input'];

export type JobHandler<T extends JobInput> = (input: T) => Promise<void>;

type JobHandlerMap = {
  [K in keyof JobMap]: JobHandler<JobMap[K]['input']>;
};

export const jobHandlerMap: JobHandlerMap = {
  'field.change': fieldChangeHandler,
  'notion.migration': notionMigrationHandler,
  'notion.page.scan': notionPageScanHandler,
  'notion.sync': notionSyncHandler,
  'notion.sync.scan': notionSyncHandler,
  'body.search.refresh': bodySearchRefreshHandler,
  'email.verify.send': emailVerifySendHandler,
  'email.password.reset.send': emailPasswordResetSendHandler,
  'email.workspace.invitation.send': emailWorkspaceInvitationSendHandler,
  'workspace.clean': workspaceCleanHandler,
  'node.clean': nodeCleanHandler,
  'node.clean.scan': nodeCleanScanHandler,
  // 'node.embed': nodeEmbedHandler,
  // 'document.embed': documentEmbedHandler,
  // 'assistant.respond': assistantRespondHandler,
  // 'node.embed.scan': nodeEmbedScanHandler,
  // 'document.embed.scan': documentEmbedScanHandler,
  'node.updates.merge': nodeUpdatesMergeHandler,
  'document.updates.merge': documentUpdatesMergeHandler,
  cleanup: cleanupHandler,
};
