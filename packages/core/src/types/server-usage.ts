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

const levelSchema = z.enum(['ok', 'warning', 'critical']);

/** A limit that the operator chose in the config file. */
export const usageLimitSchema = z.object({
  id: z.enum(['attachments', 'database']),
  usedBytes: bytes,
  limitBytes: bytes,
  usedPercent: z.number(),
  level: levelSchema,
});
export type UsageLimit = z.infer<typeof usageLimitSchema>;

const heldSchema = z.enum(['attachments', 'database']);

export const usageOverviewSchema = z.object({
  enabled: z.boolean(),
  recordingSince: z.iso.datetime().nullable(),
  /** The last hourly count of the content. */
  current: usageCapacitySchema
    .extend({ sampledAt: z.iso.datetime() })
    .nullable(),
  /** What this Tsuzunowa takes up, measured now. Null could not be measured. */
  storage: z.object({
    type: z.enum(['file', 's3', 'gcs', 'azure']),
    attachments: z.object({ files: z.number(), bytes }),
    /** Received so far of uploads that are not complete. */
    uploading: z.object({ files: z.number(), bytes: bytes.nullable() }),
    /** Copies of moved files that have not been deleted here yet. */
    copyBytes: bytes,
    /** Attachments of what is in the trash. They are part of the others. */
    trash: z.object({ files: z.number(), bytes }).optional(),
    external: z.object({ files: z.number(), bytes }).nullable(),
    database: z.object({
      bytes,
      indexBytes: bytes,
      logBytes: bytes.nullable(),
    }),
  }),
  /** Free space, which this Tsuzunowa shares with anything else there. */
  disks: z.array(
    z.object({
      holds: z.array(heldSchema),
      freeBytes: bytes,
      level: levelSchema,
    })
  ),
  /** On a disk that the application cannot see. */
  unseen: z.array(heldSchema),
  /** Not `limits`, which older apps read and which also has the disk. */
  chosenLimits: z.array(usageLimitSchema),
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
