import { z } from 'zod/v4';

/** How many nodes of a space are compared as one. */
export const nodeCheckRangeSize = 1000;

/** How many of these one request may carry. */
export const nodeCheckRangeLimit = 500;

/** How many of them one answer lists where they differ. */
export const nodeCheckListLimit = 20;

const revisionSchema = z
  .string()
  .regex(/^[0-9]{1,19}$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);

/**
 * What a device holds of a space, to find out whether something is missing
 * without sending it all again. Each range begins at the id it names and ends
 * before the next one. The last one is open.
 */
export const nodeCheckInputSchema = z.strictObject({
  rootId: z.string().min(1).max(30),
  /** Of the files only those with a later revision are compared. */
  filesAfter: revisionSchema.optional(),
  /** Nothing inside an archive is compared. */
  archives: z.boolean().optional(),
  ranges: z
    .array(
      z.strictObject({
        from: z.string().max(30),
        hash: z.string().length(64),
      })
    )
    .min(1)
    .max(nodeCheckRangeLimit),
  /** The id at which the nodes of a later request begin. */
  until: z.string().min(1).max(30).optional(),
});
export type NodeCheckInput = z.infer<typeof nodeCheckInputSchema>;

export const nodeCheckOutputSchema = z.object({
  /** What the server has in the ranges that differ: ids and revisions. */
  nodes: z.array(z.tuple([z.string(), z.string()])),
  /** The first range that differs and is not listed. Null when all are. */
  next: z.number().int().nullable(),
});
export type NodeCheckOutput = z.infer<typeof nodeCheckOutputSchema>;

/** What is hashed for a range: its nodes in the order of their ids. */
export const formatNodeCheck = (
  nodes: readonly { id: string; revision: string }[]
) => nodes.map(({ id, revision }) => `${id} ${revision}`).join(',');
