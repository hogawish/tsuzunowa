import { z } from 'zod/v4';

import {
  blockLeafSchema,
  databaseViewAttributesSchema,
  fieldAttributesSchema,
  fieldValueSchema,
  fileSubtypeSchema,
} from '@colanode/core';

// See docs/tsuzunowa-transfer.md for what the file is and why it looks so.
export const TRANSFER_FORMAT = 'tsuzunowa-transfer';
export const TRANSFER_VERSION = 1;
export const TRANSFER_MANIFEST = 'tsuzunowa.json';

const MB = 1024 * 1024;
export const transferLimits = {
  nodes: 5_000,
  files: 5_000,
  fileBytes: 512 * MB,
  manifestBytes: 64 * MB,
  /** The server refuses a request over 10 MiB, and text adds a third. */
  bodyBytes: 6 * MB,
  depth: 64,
  /** Every list or object inside the manifest, however it is nested. */
  jsonDepth: 40,
};
export type TransferLimits = typeof transferLimits;

export const formatMegabytes = (bytes: number) =>
  bytes < MB / 10
    ? 'under 0.1 MB'
    : `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;

// Ids end up as keys of objects, in links and in archive paths.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const name = z.string().max(10_000);
const count = z.number().int().nonnegative();

export const transferNoteCodes = [
  'unfinished-upload',
  'file-unavailable',
  'icon-unavailable',
  'value-without-column',
  'unsupported-value',
  'inline-view-unused',
  'formatting-left-out',
  'body-adjusted',
  'source-part-missing',
  'source-order-unknown',
  'source-deleted-omitted',
  'source-layout-flattened',
  'source-content-omitted',
  'source-link-unresolved',
] as const;
export type TransferNoteCode = (typeof transferNoteCodes)[number];

const noteSchema = z.object({
  code: z.enum(transferNoteCodes),
  nodeId: id.optional(),
  detail: z.string().max(10_000).optional(),
  count: count.optional(),
});
export type TransferNote = z.infer<typeof noteSchema>;

const blockSchema = z.object({
  id,
  type: z.string().min(1).max(64),
  parentId: id,
  index: z.string().max(1_000),
  content: z.array(blockLeafSchema).nullable().optional(),
  attrs: z.record(z.string(), z.any()).nullable().optional(),
});

const nodeBase = {
  id,
  /** The id it had before it was imported where it was exported from. */
  originId: id.optional(),
  /** Null for the one node everything else is under. */
  parentId: id.nullable(),
  name,
  avatar: id.optional(),
  createdAt: z.string().max(64).optional(),
  updatedAt: z.string().max(64).nullable().optional(),
};
const body = z.array(blockSchema).optional();

const pageSchema = z.object({
  ...nodeBase,
  kind: z.literal('page'),
  locked: z.boolean().optional(),
  body,
});
const folderSchema = z.object({ ...nodeBase, kind: z.literal('folder') });
const databaseSchema = z.object({
  ...nodeBase,
  kind: z.literal('database'),
  nameField: name.optional(),
  locked: z.boolean().optional(),
  fields: z.array(fieldAttributesSchema),
  views: z.array(
    databaseViewAttributesSchema
      .omit({ metadata: true, parentId: true, type: true })
      .extend({ id, originId: id.optional() })
  ),
});
const recordSchema = z.object({
  ...nodeBase,
  kind: z.literal('record'),
  locked: z.boolean().optional(),
  coverFileId: id.optional(),
  values: z.record(z.string(), fieldValueSchema),
  body,
});

const nodeSchema = z.discriminatedUnion('kind', [
  pageSchema,
  folderSchema,
  databaseSchema,
  recordSchema,
]);
export type TransferNode = z.infer<typeof nodeSchema>;
export type TransferDatabase = z.infer<typeof databaseSchema>;
export type TransferRecord = z.infer<typeof recordSchema>;
export type TransferView = TransferDatabase['views'][number];
export type TransferBlock = z.infer<typeof blockSchema>;

const fileSchema = z.object({
  id,
  parentId: id,
  name,
  mimeType: z.string().max(255),
  subtype: fileSubtypeSchema,
  size: count,
  path: z.string().regex(/^files\/\d{1,9}$/),
});
export type TransferFile = z.infer<typeof fileSchema>;

export const transferManifestSchema = z.object({
  format: z.literal(TRANSFER_FORMAT),
  version: z.literal(TRANSFER_VERSION),
  exportedAt: z.string().max(64),
  source: z.object({
    origin: z
      .string()
      .max(2_048)
      .refine((value) => {
        try {
          const url = new URL(value);
          return /^https?:$/.test(url.protocol) && url.origin === value;
        } catch {
          return false;
        }
      }, 'The address of the source is not valid.'),
    workspaceId: id,
  }),
  nodes: z.array(nodeSchema).min(1),
  files: z.array(fileSchema),
  icons: z.array(
    z.object({
      id,
      mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
      size: count,
      path: z.string().regex(/^files\/\d{1,9}$/),
    })
  ),
  people: z.array(
    z.object({ id, name, email: z.string().max(320).optional() })
  ),
  outside: z.array(z.object({ id, name, kind: z.string().max(32) })),
  notes: z.array(noteSchema),
});
export type TransferManifest = z.infer<typeof transferManifestSchema>;
export type TransferPerson = TransferManifest['people'][number];
export type TransferOutside = TransferManifest['outside'][number];
