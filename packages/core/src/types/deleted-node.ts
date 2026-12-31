import { z } from 'zod/v4';

const nodeIdSchema = z.string().regex(/^[a-z0-9]{28}$/);

export const deletedNodeInputSchema = z.strictObject({
  /** What was deleted. All that was inside it comes along. */
  nodeId: nodeIdSchema,
});
export type DeletedNodeInput = z.infer<typeof deletedNodeInputSchema>;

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
});
export type DeletedNode = z.infer<typeof deletedNodeSchema>;

export const deletedNodeRestoreResultSchema = z.object({
  /** Unchanged if somebody else has restored it already. */
  status: z.enum(['restored', 'unchanged']),
  /** Where it went, if that is not where it was. */
  movedTo: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type DeletedNodeRestoreResult = z.infer<
  typeof deletedNodeRestoreResultSchema
>;
