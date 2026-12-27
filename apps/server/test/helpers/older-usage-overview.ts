import { z } from 'zod/v4';

const bytes = z.number().nonnegative();
const growth = z.object({
  days: z.number().positive(),
  attachmentBytesPerDay: z.number(),
  serverAttachmentBytesPerDay: z.number().optional(),
  databaseBytesPerDay: z.number(),
});

/**
 * What an app from before the cost estimate was removed accepts. Do not update
 * it with the current schema: a server is often updated before its apps.
 */
export const olderUsageOverviewSchema = z.object({
  enabled: z.boolean(),
  recordingSince: z.iso.datetime().nullable(),
  current: z
    .object({
      nodes: z.number(),
      records: z.number(),
      files: z.number(),
      nodeBytes: bytes,
      documentBytes: bytes,
      fileBytes: bytes,
      movedFileBytes: bytes.default(0),
      historyBytes: bytes,
      sampledAt: z.iso.datetime(),
    })
    .nullable(),
  attachments: z
    .object({
      serverFiles: z.number(),
      serverBytes: bytes,
      movedFiles: z.number(),
      movedBytes: bytes,
      keptCopyBytes: bytes,
    })
    .optional(),
  database: z.object({ bytes, indexBytes: bytes }),
  storage: z.object({
    type: z.enum(['file', 's3', 'gcs', 'azure']),
    disk: z.object({ totalBytes: bytes, freeBytes: bytes }).nullable(),
  }),
  activeAccounts: z.number().int().nonnegative(),
  recentTraffic: z
    .object({ days: z.number().positive(), rxBytes: bytes, txBytes: bytes })
    .nullable(),
  growth: z.object({ week: growth.nullable(), month: growth.nullable() }),
  warnPercent: z.number(),
  criticalPercent: z.number(),
  limits: z.array(
    z.object({
      id: z.enum(['disk', 'attachments', 'database']),
      usedBytes: bytes,
      limitBytes: bytes,
      usedPercent: z.number(),
      level: z.enum(['ok', 'warning', 'critical']),
      reach: z
        .object({
          earliest: z.iso.datetime().nullable(),
          latest: z.iso.datetime().nullable(),
        })
        .nullable(),
    })
  ),
  // The estimate is shown when there is at least one.
  plans: z.array(z.unknown()),
});
