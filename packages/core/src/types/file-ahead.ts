import { z } from 'zod/v4';

import { databaseAheadNodeSchema } from '@colanode/core/types/database-ahead';

/** How many pages, rows or files one request may name. */
export const fileAheadInputLimit = 50;

export const fileAheadInputSchema = z.strictObject({
  /**
   * `parent`: every file the named nodes hold. `id`: the named files.
   * For what is archived, whatever its type: `children`, all that the named
   * nodes hold, and `node`, the named nodes with everything above them.
   */
  by: z.enum(['parent', 'id', 'children', 'node']),
  ids: z.array(z.string().min(1)).min(1).max(fileAheadInputLimit),
  /** Where the previous answer to the same question ended. */
  after: z.string().min(1).optional(),
});
export type FileAheadInput = z.infer<typeof fileAheadInputSchema>;

export const fileAheadOutputSchema = z.object({
  /** Whole nodes. What the caller may not see is left out. */
  nodes: z.array(databaseAheadNodeSchema),
  /** Files that exist but have too long a history to be handed over whole. */
  left: z.array(z.string()),
  /** Set when there is more to ask for. */
  after: z.string().nullable(),
});
export type FileAheadOutput = z.infer<typeof fileAheadOutputSchema>;

/**
 * The last revision given out. A device whose first sync leaves out the files
 * up to here receives every later change to a file through that sync.
 */
export const filePositionOutputSchema = z.object({ revision: z.string() });
export type FilePositionOutput = z.infer<typeof filePositionOutputSchema>;
