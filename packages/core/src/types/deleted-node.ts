import { z } from 'zod/v4';

const nodeIdSchema = z.string().regex(/^[a-z0-9]{28}$/);

export const deletedNodeInputSchema = z.strictObject({
  /** What was deleted. All that was inside it comes along. */
  nodeId: nodeIdSchema,
});
export type DeletedNodeInput = z.infer<typeof deletedNodeInputSchema>;

/** How many can be restored or deleted forever with one request. */
export const DELETED_NODE_BATCH = 100;

export const deletedNodeBatchInputSchema = z.strictObject({
  nodeIds: z.array(nodeIdSchema).min(1).max(DELETED_NODE_BATCH),
});

/** Only for people who can restore it. */
export const deletedNodeSchema = z.object({
  id: z.string(),
  type: z.string(),
  name: z.string(),
  deletedAt: z.string(),
  deletedBy: z.string(),
  /** When it is deleted forever. */
  expiresAt: z.string(),
  /** How much is inside it. The item itself is not counted. */
  itemCount: z.number(),
  canDeleteForever: z.boolean(),
  /** Where it was, for people who can see that. */
  parent: z.object({ id: z.string(), name: z.string() }).nullable(),
  spaceName: z.string().nullable(),
});
export type DeletedNode = z.infer<typeof deletedNodeSchema>;

/** What was deleted last comes first. */
export const deletedNodeListInputSchema = z.strictObject({
  /** Part of the name. */
  search: z.string().trim().max(200).optional(),
  cursor: z
    .strictObject({ deletedAt: z.iso.datetime(), id: nodeIdSchema })
    .optional(),
});
export type DeletedNodeListInput = z.infer<typeof deletedNodeListInputSchema>;

export const deletedNodeListSchema = z.object({
  items: z.array(deletedNodeSchema),
  nextCursor: deletedNodeListInputSchema.shape.cursor.unwrap().nullable(),
});
export type DeletedNodeList = z.infer<typeof deletedNodeListSchema>;

export const deletedNodeResultSchema = z.object({
  nodeId: z.string(),
  /** Unchanged if somebody else has restored it already. */
  status: z.enum(['restored', 'unchanged', 'deleted', 'failed']),
  /** Where it went, if that is not where it was. */
  movedTo: z.object({ id: z.string(), name: z.string() }).nullable(),
  /** Why it failed. */
  message: z.string().nullable(),
});
export type DeletedNodeResult = z.infer<typeof deletedNodeResultSchema>;

/**
 * In the order they were asked for. The last ones are missing if there was not
 * enough time for all of them, and have to be asked for again.
 */
export const deletedNodeBatchResultSchema = z.object({
  results: z.array(deletedNodeResultSchema),
});
