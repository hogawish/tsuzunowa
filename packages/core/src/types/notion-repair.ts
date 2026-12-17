import { z } from 'zod/v4';

import { databaseViewAttributesSchema } from '@colanode/core/registry/nodes/database-view';

const id = z.string().regex(/^[a-z0-9]{28}$/);
const width = z.number().finite().positive().nullish();
export const notionRepairApprovalSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const notionLinkedRepairInputSchema = z.strictObject({
  pageId: id,
  blockId: id,
  oldCopyId: id,
  sourceDatabaseId: id,
  name: z.string().trim().min(1),
  selection: z.literal('exported-row-snapshot'),
  columns: z
    .array(
      z.strictObject({
        id: z.union([z.literal('name'), id]),
        name: z.string(),
        type: z.string().optional(),
        width,
      })
    )
    .min(1),
  rows: z.array(z.strictObject({ id, name: z.string() })).min(1),
});

export const notionLinkedRepairApplySchema = z.strictObject({
  candidate: notionLinkedRepairInputSchema,
  approval: notionRepairApprovalSchema,
});

export const notionLinkedRepairResultSchema = z.strictObject({
  status: z.enum(['ready', 'applied', 'already-applied']),
  approval: notionRepairApprovalSchema.optional(),
  documentRevision: z.string(),
  viewId: id,
  view: databaseViewAttributesSchema,
  candidate: notionLinkedRepairInputSchema,
});

export type NotionLinkedRepairInput = z.infer<
  typeof notionLinkedRepairInputSchema
>;
export type NotionLinkedRepairResult = z.infer<
  typeof notionLinkedRepairResultSchema
>;
