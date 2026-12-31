import { z } from 'zod/v4';

export const workspaceRequestStateSchema = z.enum([
  'waiting',
  'returned',
  'approved',
  /** Approved, but not used in time. */
  'expired',
  'moving',
  'done',
  'withdrawn',
  'revoked',
]);
export type WorkspaceRequestState = z.infer<typeof workspaceRequestStateSchema>;

const size = z.int().nonnegative();
const requestText = (max: number, min = 1) =>
  z.string().trim().min(min).max(max);

/** How much a workspace holds that is on a device now. Nothing of what it is. */
export const workspaceRequestContentsSchema = z.strictObject({
  /** The workspace on the device, so that it is asked for only once. */
  sourceId: requestText(100),
  items: size,
  files: size,
  bytes: size,
});

export const workspaceRequestInputSchema = z.strictObject({
  name: requestText(100, 3),
  purpose: requestText(500),
  /** Left out for a new, empty workspace. */
  contents: workspaceRequestContentsSchema.optional(),
});
export type WorkspaceRequestInput = z.infer<typeof workspaceRequestInputSchema>;

export const workspaceRequestReturnSchema = z.strictObject({
  reason: requestText(1000),
});

export const workspaceRequestSchema = z.object({
  id: z.string(),
  name: z.string(),
  purpose: z.string(),
  contents: workspaceRequestContentsSchema.nullable(),
  /** How much may be moved in. Set by the approval. */
  allowed: z.object({ items: size, bytes: size }).nullable(),
  state: workspaceRequestStateSchema,
  /** Why it was returned, or why the approval was taken back. */
  reason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  endedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  workspaceId: z.string().nullable(),
});
export type WorkspaceRequest = z.infer<typeof workspaceRequestSchema>;

export const ownWorkspaceRequestsSchema = z.object({
  requests: z.array(workspaceRequestSchema),
});

const person = z.object({ id: z.string(), name: z.string().nullable() });
export const administeredWorkspaceRequestSchema = workspaceRequestSchema.extend(
  {
    account: person.extend({ email: z.string().nullable() }),
    /** Who approved or returned it. */
    decidedBy: person.nullable(),
    /** Who withdrew it or took the approval back. */
    endedBy: person.nullable(),
  }
);
export type AdministeredWorkspaceRequest = z.infer<
  typeof administeredWorkspaceRequestSchema
>;

export const workspaceRequestPageSchema = z.object({
  /** Only a server where administrators decide who creates workspaces. */
  enabled: z.boolean(),
  waiting: z.int().nonnegative(),
  items: z.array(administeredWorkspaceRequestSchema),
  nextCursor: z.string().nullable(),
});
export type WorkspaceRequestPage = z.infer<typeof workspaceRequestPageSchema>;
