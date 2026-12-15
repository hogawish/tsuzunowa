import { z } from 'zod/v4';

/**
 * How many nodes one request may ask about. A reader asks only for what is in
 * front of them, so a batch stays small; the cap keeps one request from
 * carrying an unbounded number of update chains.
 */
export const nodeCatchUpPageSize = 50;

/**
 * How many updates one answer may carry. The node limit alone does not bound
 * a response: fifty nodes can have a long history between them. An answer cut
 * here is not a loss, because the regular stream still has everything after
 * what was handed over.
 */
export const nodeCatchUpUpdateLimit = 200;

/**
 * How large one answer may get, in bytes of the updates it carries. An update
 * holds a document's state, so a handful of them can outweigh a great many
 * small ones.
 */
export const nodeCatchUpByteLimit = 2 * 1024 * 1024;

const nodeCatchUpRequestSchema = z.object({
  id: z.string(),
  /**
   * The server revision this device has already applied for the node, or '0'
   * for a node it does not hold. Everything after it is returned, in order,
   * so the node is left exactly where the stream would have left it.
   */
  after: z.string(),
});

export const nodeCatchUpInputSchema = z.object({
  nodes: z.array(nodeCatchUpRequestSchema).min(1).max(nodeCatchUpPageSize),
});

export type NodeCatchUpRequest = z.infer<typeof nodeCatchUpRequestSchema>;
export type NodeCatchUpInput = z.infer<typeof nodeCatchUpInputSchema>;

const nodeCatchUpUpdateSchema = z.object({
  id: z.string(),
  nodeId: z.string(),
  rootId: z.string(),
  workspaceId: z.string(),
  revision: z.string(),
  hasDocument: z.boolean().optional(),
  /** The update itself, base64 encoded, as the stream sends it. */
  data: z.string(),
  createdAt: z.string(),
  createdBy: z.string(),
  mergedUpdates: z
    .array(
      z.object({
        id: z.string(),
        createdAt: z.string(),
        createdBy: z.string(),
      })
    )
    .nullish(),
});

export const nodeCatchUpOutputSchema = z.object({
  /**
   * The updates the caller is missing, oldest first. A node the caller cannot
   * see, or that no longer exists, contributes nothing rather than being
   * reported: either way the caller has nothing to apply.
   */
  updates: z.array(nodeCatchUpUpdateSchema),
});

export type NodeCatchUpUpdate = z.infer<typeof nodeCatchUpUpdateSchema>;
export type NodeCatchUpOutput = z.infer<typeof nodeCatchUpOutputSchema>;
