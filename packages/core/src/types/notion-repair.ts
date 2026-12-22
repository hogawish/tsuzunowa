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

export const notionRepairFollowupInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('row-body'),
    sourcePageId: id,
    targetRecordId: id,
    targetDatabaseId: id,
    mode: z.enum(['fill-empty', 'append']),
  }),
  z.strictObject({
    kind: z.literal('parent'),
    nodeId: id,
    originalParentId: id,
    parentId: id,
  }),
  z
    .strictObject({
      kind: z.literal('column'),
      databaseId: id,
      sourceFieldId: id,
      fieldType: z.enum(['select', 'multi_select', 'date']),
      multiSelectFormat: z.enum(['json', 'comma-separated']).optional(),
      recordIds: z
        .array(id)
        .min(1)
        .max(200)
        .refine(
          (ids) => new Set(ids).size === ids.length,
          'Select each record once.'
        ),
    })
    .refine(
      (value) =>
        value.fieldType === 'multi_select'
          ? !!value.multiSelectFormat
          : !value.multiSelectFormat,
      'Specify the format for a multi-select column.'
    ),
  // A view made for a table embedded in a page is marked inline, so the
  // database it reads does not offer it as a tab to everyone. Views
  // imported before the mark existed carry none. Each entry names the
  // block that shows the view, so the server can see for itself that the
  // view belongs to that block and not to the database's own tabs.
  z.strictObject({
    kind: z.literal('inline-views'),
    views: z
      .array(
        z.strictObject({
          pageId: id,
          blockId: id,
          viewId: id,
          databaseId: id,
        })
      )
      .min(1)
      .max(200)
      .refine(
        (views) =>
          new Set(views.map((view) => view.viewId)).size === views.length,
        'Mark each view once.'
      ),
  }),
]);
export const notionRepairFollowupApplySchema = z.strictObject({
  candidate: notionRepairFollowupInputSchema,
  approval: notionRepairApprovalSchema,
});
export const notionRepairFollowupResultSchema = z.strictObject({
  status: z.enum(['ready', 'applied', 'already-applied', 'blocked']),
  approval: notionRepairApprovalSchema.optional(),
  operationId: notionRepairApprovalSchema,
  candidate: notionRepairFollowupInputSchema,
  details: z.record(z.string(), z.unknown()),
});
export type NotionRepairFollowupInput = z.infer<
  typeof notionRepairFollowupInputSchema
>;
export type NotionRepairFollowupResult = z.infer<
  typeof notionRepairFollowupResultSchema
>;
