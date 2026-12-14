import { z } from 'zod/v4';

export const workspaceCreationGrantSchema = z.object({
  accountId: z.string(),
  allowed: z.boolean(),
  changedBy: z.string().nullable(),
  changedAt: z.iso.datetime().nullable(),
});

export const workspaceCreationTargetSchema =
  workspaceCreationGrantSchema.extend({
    name: z.string(),
    email: z.string(),
    active: z.boolean(),
  });

export type WorkspaceCreationGrant = z.infer<
  typeof workspaceCreationGrantSchema
>;
export type WorkspaceCreationTarget = z.infer<
  typeof workspaceCreationTargetSchema
>;

export type WorkspaceCreationGrantMutationInput = {
  type: 'workspace.creation-grant';
  operatorAccountId: string;
} & (
  | { action: 'lookup'; email: string }
  | { action: 'set'; accountId: string; allowed: boolean }
);

export type WorkspaceCreationGrantMutationOutput =
  | { action: 'lookup'; target: WorkspaceCreationTarget }
  | { action: 'set'; grant: WorkspaceCreationGrant };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.creation-grant': {
      input: WorkspaceCreationGrantMutationInput;
      output: WorkspaceCreationGrantMutationOutput;
    };
  }
}
