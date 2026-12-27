import { z } from 'zod/v4';

import { databaseAheadNodeSchema } from '@colanode/core/types/database-ahead';

/** How many nodes one answer may name besides the opened one and its parents. */
export const nodeAheadHeldLimit = 200;

export const nodeAheadInputSchema = z.strictObject({
  nodeId: z.string().min(1),
});
export type NodeAheadInput = z.infer<typeof nodeAheadInputSchema>;

export const nodeAheadOutputSchema = z.object({
  /**
   * The node asked for with everything above it, then what its page shows:
   * databases with their views, pages, folders and files. Empty when the
   * caller may not see it. What did not fit is left to regular sync.
   */
  nodes: z.array(databaseAheadNodeSchema),
});
export type NodeAheadOutput = z.infer<typeof nodeAheadOutputSchema>;
