import { z } from 'zod/v4';

export const usageRangeSchema = z.enum(['24h', '7d', '30d', '1y']);
export type UsageRange = z.infer<typeof usageRangeSchema>;

const bytes = z.number().nonnegative();

export const usageCapacitySchema = z.object({
  nodes: z.number(),
  records: z.number(),
  files: z.number(),
  nodeBytes: bytes,
  documentBytes: bytes,
  /** All attachments, wherever they are. */
  fileBytes: bytes,
  /** The part of `fileBytes` that is in an external storage. */
  movedFileBytes: bytes.default(0),
  historyBytes: bytes,
});
export type UsageCapacity = z.infer<typeof usageCapacitySchema>;

const cloudPriceSchema = z.object({
  usd: z.number().nonnegative(),
  detail: z.string(),
  sourceUrl: z.url({ protocol: /^https$/ }),
  checkedAt: z.iso.date(),
});

/** Hourly for servers, monthly per GB for storage, per GB for traffic. */
export const cloudPriceItems = [
  'appServerLow',
  'appServerHigh',
  'databaseServerLow',
  'databaseServerHigh',
  'databaseStorage',
  'databaseBackup',
  'objectStorage',
  'egress',
  'storageRequests',
] as const;
export type CloudPriceItem = (typeof cloudPriceItems)[number];

export const cloudPlanSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Attachments leave the server's cloud, so new uploads are charged too. */
  externalObjectStorage: z.boolean().default(false),
  freeEgressGb: z.number().nonnegative().default(0),
  prices: z.record(z.enum(cloudPriceItems), cloudPriceSchema),
});
export type CloudPlan = z.infer<typeof cloudPlanSchema>;

const growthSchema = z.object({
  days: z.number().positive(),
  attachmentBytesPerDay: z.number(),
  /** The growth of what stays on the server. */
  serverAttachmentBytesPerDay: z.number().optional(),
  databaseBytesPerDay: z.number(),
});
export type UsageGrowth = z.infer<typeof growthSchema>;

export const usageLimitSchema = z.object({
  id: z.enum(['disk', 'attachments', 'database']),
  usedBytes: bytes,
  limitBytes: bytes,
  usedPercent: z.number(),
  level: z.enum(['ok', 'warning', 'critical']),
  /** Null until enough daily samples exist to measure growth. */
  reach: z
    .object({
      earliest: z.iso.datetime().nullable(),
      latest: z.iso.datetime().nullable(),
    })
    .nullable(),
});
export type UsageLimit = z.infer<typeof usageLimitSchema>;

export const usageOverviewSchema = z.object({
  enabled: z.boolean(),
  recordingSince: z.iso.datetime().nullable(),
  current: usageCapacitySchema
    .extend({ sampledAt: z.iso.datetime() })
    .nullable(),
  /** Measured now. Missing from servers that keep every file themselves. */
  attachments: z
    .object({
      serverFiles: z.number(),
      serverBytes: bytes,
      movedFiles: z.number(),
      movedBytes: bytes,
      /** Moved files whose copy on the server has not been deleted yet. */
      keptCopyBytes: bytes,
    })
    .optional(),
  database: z.object({ bytes, indexBytes: bytes }),
  storage: z.object({
    type: z.enum(['file', 's3', 'gcs', 'azure']),
    disk: z.object({ totalBytes: bytes, freeBytes: bytes }).nullable(),
  }),
  activeAccounts: z.number().int().nonnegative(),
  /** Traffic of the last 30 days, and how many of them were recorded. */
  recentTraffic: z
    .object({ days: z.number().positive(), rxBytes: bytes, txBytes: bytes })
    .nullable(),
  growth: z.object({
    week: growthSchema.nullable(),
    month: growthSchema.nullable(),
  }),
  warnPercent: z.number(),
  criticalPercent: z.number(),
  limits: z.array(usageLimitSchema),
  plans: z.array(cloudPlanSchema),
});
export type UsageOverview = z.infer<typeof usageOverviewSchema>;

/** A Workspace or Space. A hidden one exists, but the reader cannot open it. */
const usageScopeNameSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  hidden: z.boolean().optional(),
  deleted: z.boolean().optional(),
});
export type UsageScopeName = z.infer<typeof usageScopeNameSchema>;

export const usageSeriesSchema = z.object({
  range: usageRangeSchema,
  minutes: z.number().int().positive(),
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  workspace: usageScopeNameSchema.nullable(),
  space: usageScopeNameSchema.nullable(),
  /** Buckets in which the server recorded anything. Others are gaps. */
  recorded: z.array(z.iso.datetime()),
  capacity: z.array(usageCapacitySchema.extend({ at: z.iso.datetime() })),
  traffic: z.array(
    z.object({ at: z.iso.datetime(), rxBytes: bytes, txBytes: bytes })
  ),
  children: z.array(
    usageScopeNameSchema.extend({
      capacity: usageCapacitySchema.nullable(),
      rxBytes: bytes,
      txBytes: bytes,
    })
  ),
});
export type UsageSeries = z.infer<typeof usageSeriesSchema>;
