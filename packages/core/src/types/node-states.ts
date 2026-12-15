import { z } from 'zod/v4';

/**
 * How many node states one request may ask for. A client asks for a state
 * only when it needs one, so a batch stays small; the cap is here to keep a
 * single request from merging an unbounded number of update chains.
 */
export const nodeStatesPageSize = 100;

export const nodeStatesInputSchema = z.object({
  ids: z.array(z.string()).min(1).max(nodeStatesPageSize),
});

export type NodeStatesInput = z.infer<typeof nodeStatesInputSchema>;

const nodeStateSchema = z.object({
  id: z.string(),
  revision: z.string(),
  /** The merged CRDT state of the node, base64 encoded. */
  state: z.string(),
});

export const nodeStatesOutputSchema = z.object({
  /**
   * The states that could be read. An id the caller cannot see, or that no
   * longer exists, is left out rather than reported: the caller treats a
   * missing state the same way either way.
   */
  states: z.array(nodeStateSchema),
});

export type NodeState = z.infer<typeof nodeStateSchema>;
export type NodeStatesOutput = z.infer<typeof nodeStatesOutputSchema>;
