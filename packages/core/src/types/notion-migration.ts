import { z } from 'zod/v4';

export const notionSourceId = z
  .string()
  .regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i)
  .transform((value) => value.replaceAll('-', '').toLowerCase());
export const migrationId = z.string().regex(/^[a-z0-9]{28}$/);
export const notionConnectionInput = z.object({
  name: z.string().trim().min(1).max(100),
  token: z.string().trim().min(1).max(1000),
});
export const notionPreviewInput = z.object({
  databaseId: migrationId,
  connectionId: migrationId,
  dataSourceId: notionSourceId,
  approximateViews: z.array(notionSourceId).max(100).default([]),
  // Destination field ID -> source property ID; "name" denotes the title.
  matchFields: z
    .record(z.string().min(1).max(100), z.string().min(1).max(100))
    .refine(
      (value) =>
        Object.keys(value).length > 0 && Object.keys(value).length <= 10
    ),
});
export type NotionPreviewInput = z.infer<typeof notionPreviewInput>;
export type NotionConnection = {
  id: string;
  name: string;
  enabled: boolean;
  updatedAt: string;
  identityVerified?: boolean;
  restricted?: boolean;
  credentialsUnavailable?: boolean;
  retryAt?: string;
};
export type MigrationDifference = {
  code: string;
  source?: { id?: string; path?: string };
  destination?: { id: string };
  setting?: string;
  view?: string;
  // The converter could not carry this setting over, but what it produced
  // still shows every record the Notion view showed. The view is imported
  // and this difference says what it lost. Without the flag the view waits
  // for a person to accept it.
  approximate?: boolean;
  count?: number;
};
export type MigrationRun = {
  connectionId?: string | null;
  sourceDatabaseId?: string | null;
  id: string;
  databaseId: string;
  kind: 'zip' | 'enrich' | 'sync';
  status: string;
  phase: string;
  createdAt: string;
  updatedAt: string;
  bytes: number;
  entries: number;
  planHash: string | null;
  error: string | null;
};
export type MigrationEntry = {
  key: string;
  kind: string;
  sourceId: string | null;
  destinationId: string | null;
  state: string;
  data: Record<string, unknown>;
};
export const zipMigrationEntry = z.object({
  key: z.string().min(1).max(1000),
  sourceId: notionSourceId.nullable(),
  destinationId: migrationId,
  sourcePath: z.string().max(1000),
  kind: z.enum(['database', 'record']),
});
