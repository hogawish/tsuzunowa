import { z } from 'zod/v4';

export const databaseAheadRowLimit = 100;
export const databaseAheadByteLimit = 2 * 1024 * 1024;

// Only the first page in default or Name order. No property, filter,
// manual IDs, group, offset or search terms can cross this boundary.
export const databaseAheadRowsSchema = z.strictObject({
  limit: z.number().int().min(1).max(databaseAheadRowLimit),
  nameDirection: z.enum(['asc', 'desc']).optional(),
  locale: z.enum(['ja', 'und']).optional(),
});
export const databaseAheadInputSchema = z.strictObject({
  databaseId: z.string().min(1),
  rows: databaseAheadRowsSchema,
});
export type DatabaseAheadRows = z.infer<typeof databaseAheadRowsSchema>;
export type DatabaseAheadInput = z.infer<typeof databaseAheadInputSchema>;

export const databaseAheadNodeSchema = z.object({
  id: z.string(),
  rootId: z.string(),
  /** The revision `state` describes. */
  revision: z.string(),
  /** Every update up to that revision merged into one, base64 encoded. */
  state: z.string(),
  hasDocument: z.boolean(),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
});

export const databaseAheadOutputSchema = z.object({
  /**
   * Whole nodes, for a device that does not hold them. A node the caller may
   * not see, or that did not fit, is left out: regular sync still has it.
   */
  nodes: z.array(databaseAheadNodeSchema),
  /** How many rows the page has, whether or not they all fit. */
  rowCount: z.number(),
  hasMore: z.boolean(),
});

export type DatabaseAheadNode = z.infer<typeof databaseAheadNodeSchema>;
export type DatabaseAheadOutput = z.infer<typeof databaseAheadOutputSchema>;
