import { z } from 'zod/v4';

/** The storage that receives every upload, as rules and rows name it. */
export const serverStorageId = 'primary';

export const storageFileKinds = [
  'image',
  'video',
  'audio',
  'pdf',
  'other',
] as const;
export type StorageFileKind = (typeof storageFileKinds)[number];

/** Which files go where. The storage is always named, never worked out. */
export const storageRuleSchema = z.strictObject({
  workspaces: z.union([
    z.literal('all'),
    z.strictObject({ only: z.array(z.string()).min(1) }),
    z.strictObject({ except: z.array(z.string()) }),
  ]),
  kinds: z.array(z.enum(storageFileKinds)).min(1).nullable(),
  minBytes: z.number().int().nonnegative(),
  /** An external storage, or `primary` to keep the file on the server. */
  storageId: z.string().min(1),
});
export type StorageRule = z.infer<typeof storageRuleSchema>;
export const storageRulesSchema = z.array(storageRuleSchema).max(50);

const amountSchema = z.object({
  files: z.number().nonnegative(),
  bytes: z.number().nonnegative(),
});
export type StorageAmount = z.infer<typeof amountSchema>;

export const serverStorageSchema = z.object({
  id: z.string(),
  /** Null when files are in it, but the server has no configuration for it. */
  type: z.enum(['file', 's3', 'gcs', 'azure']).nullable(),
  /** Whether this version can move files to a storage of this type. */
  movable: z.boolean(),
  registered: z.boolean(),
  /**
   * Whether this server was confirmed as the one that changes it. One that was
   * not, such as a server on a copy of the database, only reads.
   */
  confirmed: z.boolean(),
  /** Why the server has stopped changing it. Does not pass on its own. */
  stopReason: z.string().nullable(),
  /** Asked just now. Null unless it is registered and configured. */
  connection: z.enum(['ok', 'marker_missing', 'unreachable']).nullable(),
  /**
   * A directory on the disk that receives uploads, so moving frees nothing.
   * Also what the place of a file server looks like while it is not mounted.
   */
  onUploadDisk: z.boolean(),
  lastMovedAt: z.iso.datetime().nullable(),
  stored: amountSchema,
  waiting: amountSchema,
  /** Files that could not be moved, by the kind of error. */
  problems: z.array(
    z.object({ code: z.string(), files: z.number(), final: z.boolean() })
  ),
});
export type ServerStorage = z.infer<typeof serverStorageSchema>;

export const serverStorageOverviewSchema = z.object({
  enabled: z.boolean(),
  rules: z.array(storageRuleSchema),
  version: z.number().int(),
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: z.string().nullable(),
  storages: z.array(serverStorageSchema),
  /** Whether the server has a place to keep the proof that it may write. */
  hasIdentityDirectory: z.boolean(),
  /** Null when uploads are not received on a disk of the server. */
  disk: z
    .object({
      totalBytes: z.number(),
      freeBytes: z.number(),
      /** New uploads wait while less than this is free. */
      floorBytes: z.number(),
      uploadsWait: z.boolean(),
      /** What the server can still free by itself. */
      freeable: amountSchema,
    })
    .nullable(),
  workspaces: z.array(
    z.object({ id: z.string(), name: z.string(), personal: z.boolean() })
  ),
});
export type ServerStorageOverview = z.infer<typeof serverStorageOverviewSchema>;

/** How many of the attachments there are today would fit each rule. */
export const storageRulePreviewSchema = z.object({
  rules: z.array(amountSchema),
  unmatched: amountSchema,
});
export type StorageRulePreview = z.infer<typeof storageRulePreviewSchema>;
