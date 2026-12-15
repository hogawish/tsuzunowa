import { z } from 'zod/v4';

import { workspaceCreationTargetSchema } from '@colanode/client/mutations';

export const workspaceCreationGrantPageSchema = z.object({
  items: z.array(workspaceCreationTargetSchema),
  nextCursor: z.string().nullable(),
});
export const workspaceCreationAuditPageSchema = z.object({
  items: z.array(
    z.object({
      sequence: z.string(),
      allowed: z.boolean(),
      changedBy: z.string(),
      changedAt: z.iso.datetime(),
      actorName: z.string().nullable(),
    })
  ),
  nextCursor: z.string().nullable(),
});

export type WorkspaceCreationGrantsQueryInput = {
  type: 'workspace.creation-grants';
  accountId: string;
  cursor?: string;
} & ({ operation: 'list' } | { operation: 'audit'; targetAccountId: string });

declare module '@colanode/client/queries' {
  interface QueryMap {
    'workspace.creation-grants': {
      input: WorkspaceCreationGrantsQueryInput;
      output:
        | {
            kind: 'list';
            page: z.infer<typeof workspaceCreationGrantPageSchema>;
          }
        | {
            kind: 'audit';
            page: z.infer<typeof workspaceCreationAuditPageSchema>;
          };
    };
  }
}
