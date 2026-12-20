import { z } from 'zod/v4';

import { migrationId } from './notion-migration';

export const notionSyncPolicy = z.enum(['inherit', 'on', 'off']);
export const notionSyncSettings = z.object({
  enabled: z.boolean(),
  intervalSeconds: z.number().int().min(60).max(86400),
});
export const notionSyncLink = z.object({
  runId: migrationId,
  confirmBaselineOnly: z.literal(true),
  confirmSourceDelegation: z.literal(true),
});
export type NotionSyncSettings = z.infer<typeof notionSyncSettings>;
export type NotionSyncTarget = {
  databaseId: string;
  connectionId: string;
  sourceDatabaseId: string;
  actorId: string;
  approvedBy: string;
  approvedAt: string;
  grantRevoked: boolean;
  policy: z.infer<typeof notionSyncPolicy>;
  baselineComplete: boolean;
  activeRunId: string | null;
  status: string | null;
  dryRun: boolean;
  error: string | null;
  cursor: string | null;
  nextAt: string;
  managedFields: { id: string; name: string }[];
};
