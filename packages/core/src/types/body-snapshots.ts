import { z } from 'zod/v4';

/** How many bodies one request may ask for, as many as nodes to catch up on. */
export const bodySnapshotsPageSize = 50;

export const bodySnapshotsInputSchema = z.object({
  ids: z.array(z.string()).min(1).max(bodySnapshotsPageSize),
});

export type BodySnapshotsInput = z.infer<typeof bodySnapshotsInputSchema>;

const bodyStateSchema = z.object({
  id: z.string(),
  /** Null when nothing was ever written on the page. */
  revision: z.string().nullable(),
  /** The merged CRDT state of the body, base64 encoded. */
  state: z.string().nullable(),
});

export const bodySnapshotsOutputSchema = z.object({
  /**
   * One that is left out was not answered for: the caller cannot read all of
   * it, it is gone, or it did not fit. Asked for by itself, the server says
   * which.
   */
  snapshots: z.array(bodyStateSchema),
});

export type BodyState = z.infer<typeof bodyStateSchema>;
export type BodySnapshotsOutput = z.infer<typeof bodySnapshotsOutputSchema>;
