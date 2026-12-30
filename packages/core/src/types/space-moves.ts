import { z } from 'zod/v4';

const nodeIdSchema = z.string().regex(/^[a-z0-9]{28}$/);

/** Moving a page, database or folder, with all it holds, to another parent. */
export const spaceMoveInputSchema = z.strictObject({
  nodeId: nodeIdSchema,
  originalParentId: nodeIdSchema,
  parentId: nodeIdSchema,
  /** The sibling to put it after, or null for first. Without it, the place is
   *  the one the item would have if it had been made there. */
  after: z.union([nodeIdSchema, z.literal('last')]).nullish(),
});
export type SpaceMoveInput = z.infer<typeof spaceMoveInputSchema>;

/** What becomes of the pages shared with single people or groups. */
export const spaceMoveSharesSchema = z.enum(['keep', 'remove']);
export type SpaceMoveShares = z.infer<typeof spaceMoveSharesSchema>;

export const spaceMoveApplySchema = z.strictObject({
  candidate: spaceMoveInputSchema,
  shares: spaceMoveSharesSchema,
  approval: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SpaceMoveApplyInput = z.infer<typeof spaceMoveApplySchema>;

const roleSchema = z.enum(['admin', 'editor', 'collaborator', 'viewer']);

const insideSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    // Still reads the pages below that are shared with them.
    keepsShared: z.boolean(),
  })
);

const spaceMoveAudienceSchema = z.object({
  gains: z.array(z.object({ id: z.string(), name: z.string() })),
  loses: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      // Still reads the pages below that are shared with them.
      keepsShared: z.boolean(),
    })
  ),
  changes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      from: roleSchema,
      to: roleSchema,
    })
  ),
  /** See the item before and after, but not the same part of what it holds. */
  moreInside: insideSchema.optional(),
  lessInside: insideSchema.optional(),
});
export type SpaceMoveAudience = z.infer<typeof spaceMoveAudienceSchema>;

export const spaceMovePreviewSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('blocked'), reason: z.string() }),
  z.object({
    status: z.literal('ready'),
    approval: z.string(),
    itemCount: z.number(),
    fromSpace: z.string(),
    toSpace: z.string(),
    /** The names from the Space down to the parent. */
    from: z.array(z.string()),
    to: z.array(z.string()),
    isSameSpace: z.boolean(),
    /** People invited to a page above who have not answered yet. */
    invitedAbove: z.number(),
    shares: z.object({
      people: z.number(),
      groups: z.number(),
      invitations: z.number(),
    }),
    audience: z.object({
      keep: spaceMoveAudienceSchema,
      remove: spaceMoveAudienceSchema,
    }),
  }),
]);
export type SpaceMovePreview = z.infer<typeof spaceMovePreviewSchema>;

export const spaceMoveResultSchema = z.object({
  status: z.literal('applied'),
  itemCount: z.number(),
});
export type SpaceMoveResult = z.infer<typeof spaceMoveResultSchema>;
