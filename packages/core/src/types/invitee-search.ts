import { z } from 'zod/v4';

import type { NodeRole } from '@colanode/core/registry/nodes/core';
import type { WorkspaceRole } from '@colanode/core/types/workspaces';

export const inviteeSearchTargetSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.enum(['page', 'space']), id: z.string().max(64) }),
  z.strictObject({ type: z.literal('workspace') }),
]);

export type InviteeSearchTarget = z.infer<typeof inviteeSearchTargetSchema>;

export const inviteeSearchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(256),
  target: inviteeSearchTargetSchema,
});

export type InviteeSearchInput = z.infer<typeof inviteeSearchInputSchema>;

export type InviteeCandidate = {
  name: string;
  email: string;
  avatar: string | null;
  inWorkspace: boolean;
  /** Current access to the page, Space or Workspace. */
  currentRole: NodeRole | WorkspaceRole | null;
};

export type InviteeSearchResult = { people: InviteeCandidate[] };
