import type { WorkspaceRequestInput } from '@colanode/core';

export type WorkspaceRequestMutationInput = {
  type: 'workspace.request';
  accountId: string;
} & (
  | { action: 'ask'; request: WorkspaceRequestInput }
  | { action: 'withdraw'; requestId: string }
);

export type WorkspaceRequestDecisionMutationInput = {
  type: 'workspace.request.decide';
  /** The server administrator. */
  accountId: string;
  requestId: string;
} & ({ action: 'approve' } | { action: 'return' | 'revoke'; reason: string });

export type WorkspaceRequestMutationOutput = { success: boolean };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.request': {
      input: WorkspaceRequestMutationInput;
      output: WorkspaceRequestMutationOutput;
    };
    'workspace.request.decide': {
      input: WorkspaceRequestDecisionMutationInput;
      output: WorkspaceRequestMutationOutput;
    };
  }
}
