import { z } from 'zod/v4';

import { extractNodeRole } from '@colanode/core/lib/nodes';
import { hasNodeRole } from '@colanode/core/lib/permissions';
import { NodeModel } from '@colanode/core/registry/nodes/core';
import { nodeMetadataSchema } from '@colanode/core/registry/nodes/metadata';

import { databaseCanvasSchema } from './database-canvas';

export const databaseViewFieldAttributesSchema = z.object({
  id: z.string(),
  width: z.number().nullable().optional(),
  display: z.boolean().nullable().optional(),
  index: z.string().nullable().optional(),
});

export type DatabaseViewFieldAttributes = z.infer<
  typeof databaseViewFieldAttributesSchema
>;

export const databaseViewFieldFilterAttributesSchema = z.object({
  id: z.string(),
  fieldId: z.string(),
  type: z.literal('field'),
  operator: z.string(),
  value: z
    .union([z.string(), z.number(), z.boolean(), z.array(z.string())])
    .nullable()
    .optional(),
});

export type DatabaseViewFieldFilterAttributes = z.infer<
  typeof databaseViewFieldFilterAttributesSchema
>;

export const databaseViewGroupFilterAttributesSchema = z.object({
  id: z.string(),
  type: z.literal('group'),
  operator: z.enum(['and', 'or']),
  filters: z.array(databaseViewFieldFilterAttributesSchema),
});

export type DatabaseViewGroupFilterAttributes = z.infer<
  typeof databaseViewGroupFilterAttributesSchema
>;

export const databaseViewSortAttributesSchema = z.object({
  id: z.string(),
  fieldId: z.string(),
  direction: z.enum(['asc', 'desc']),
});

export type DatabaseViewSortAttributes = z.infer<
  typeof databaseViewSortAttributesSchema
>;

export const databaseViewFilterAttributesSchema = z.discriminatedUnion('type', [
  databaseViewFieldFilterAttributesSchema,
  databaseViewGroupFilterAttributesSchema,
]);

export type DatabaseViewFilterAttributes = z.infer<
  typeof databaseViewFilterAttributesSchema
>;

export const databaseTimelineSchema = z.object({
  // The date a bar starts on. Left out until somebody picks a field.
  startFieldId: z.string().nullable().optional(),
  // The last day a bar covers, that day included. Without it, or on a record
  // that leaves it blank, a bar is one day long.
  endFieldId: z.string().nullable().optional(),
  // The zoom a reader starts from.
  scale: z.enum(['day', 'week', 'month']).nullable().optional(),
});

export type DatabaseTimelineAttributes = z.infer<typeof databaseTimelineSchema>;
export type DatabaseTimelineScale = NonNullable<
  DatabaseTimelineAttributes['scale']
>;

export const databaseViewAttributesSchema = z.object({
  type: z.literal('database_view'),
  metadata: nodeMetadataSchema.optional(),
  parentId: z.string(),
  layout: z.enum(['table', 'board', 'calendar', 'canvas', 'gallery', 'list']),
  name: z.string(),
  avatar: z.string().nullable().optional(),
  index: z.string(),
  fields: z
    .record(z.string(), databaseViewFieldAttributesSchema)
    .optional()
    .nullable(),
  filters: z
    .record(z.string(), databaseViewFilterAttributesSchema)
    .optional()
    .nullable(),
  sorts: z
    .record(z.string(), databaseViewSortAttributesSchema)
    .optional()
    .nullable(),
  groupBy: z.string().nullable().optional(),
  manualSort: z.boolean().optional(),
  manualRowOrder: z.array(z.string()).readonly().optional(),
  // The exact rows the view shows, picked by a person or kept by an import.
  // Any view can have it, so it says nothing about where the view came from.
  recordIds: z.array(z.string()).readonly().optional(),
  // Whether that selection narrows the view. Only an explicit false turns it
  // off, and the selection itself is kept so it can be turned on again.
  recordIdsEnabled: z.boolean().optional(),
  // Marks a view that exists only to render an embedded block on a page.
  // The database does not own it as one of its own tabs: the block on the
  // page is the only way in, so it is left out of the tab row and of the
  // view list in the sidebar.
  inline: z.boolean().optional(),
  // Each column order is replaced as a whole by the CRDT. Concurrent edits
  // to a column converge on one sequence instead of merging array positions.
  boardCardOrder: z
    .record(z.string(), z.array(z.string()).readonly())
    .optional(),
  canvas: databaseCanvasSchema.optional(),
  // Draws a table's rows as bars over time. It is stored beside the 'table'
  // layout and not as a layout of its own: an open tab keeps its old code
  // until its reader accepts an update, and a layout that code has never
  // heard of replaces the whole page with an error. This way it shows the
  // same rows as a table. Read it through getDatabaseViewLayout.
  timeline: databaseTimelineSchema.nullable().optional(),
  // How many rows the view reads before the reader asks for more. Left out
  // when the view follows each reader's own default.
  rowsPerPage: z.number().int().positive().nullable().optional(),
  nameWidth: z.number().nullable().optional(),
  // Whether a table shows the whole of a long value on as many lines as it
  // takes. Left out, every row is one line high.
  wrapCells: z.boolean().optional(),
  galleryCover: z.enum(['none', 'first-image', 'page-cover']).optional(),
  galleryCoverSize: z.enum(['small', 'medium', 'large']).optional(),
  galleryCoverAspect: z.enum(['contain', 'cover']).optional(),
  galleryCardLayout: z.enum(['list', 'compact']).optional(),
});

export type DatabaseViewAttributes = z.infer<
  typeof databaseViewAttributesSchema
>;
export type DatabaseViewLayout =
  | 'table'
  | 'board'
  | 'calendar'
  | 'canvas'
  | 'gallery'
  | 'list'
  | 'timeline';

/** The layout a view is drawn in, which is not always the one it stores. */
export const getDatabaseViewLayout = (
  view: Pick<DatabaseViewAttributes, 'layout' | 'timeline'>
): DatabaseViewLayout =>
  view.layout === 'table' && view.timeline ? 'timeline' : view.layout;

export const databaseViewModel: NodeModel = {
  type: 'database_view',
  attributesSchema: databaseViewAttributesSchema,
  canCreate: (context) => {
    if (context.tree.some((n) => 'publicationId' in n && !!n.publicationId))
      return false;
    if (context.tree.length === 0) {
      return false;
    }

    const role = extractNodeRole(
      context.tree,
      context.user.id,
      context.user.groupRoles
    );
    if (!role) {
      return false;
    }

    return hasNodeRole(role, 'editor');
  },
  canUpdateAttributes: (context) => {
    if (context.tree.some((n) => 'publicationId' in n && !!n.publicationId))
      return false;
    if (context.tree.length === 0) {
      return false;
    }

    const role = extractNodeRole(
      context.tree,
      context.user.id,
      context.user.groupRoles
    );
    if (!role) {
      return false;
    }

    return hasNodeRole(role, 'editor');
  },
  canUpdateDocument: () => {
    return false;
  },
  canDelete: (context) => {
    if (context.tree.some((n) => 'publicationId' in n && !!n.publicationId))
      return false;
    if (context.tree.length === 0) {
      return false;
    }

    const role = extractNodeRole(
      context.tree,
      context.user.id,
      context.user.groupRoles
    );
    if (!role) {
      return false;
    }

    return hasNodeRole(role, 'editor');
  },
  canReact: () => {
    return false;
  },
  extractText: (_, attributes) => {
    if (attributes.type !== 'database_view') {
      throw new Error('Invalid node type');
    }

    return {
      name: attributes.name,
      attributes: null,
    };
  },
  extractMentions: () => {
    return [];
  },
};
