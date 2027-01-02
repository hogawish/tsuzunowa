import type { AgentKey, AgentKeyAudience } from '@colanode/client/queries';
type KeyDetails = {
  name: string;
  scopes: Record<string, 'read' | 'write'>;
  expiresAt: string;
  allowWorkspaceCreation?: boolean;
  allowSpaceCreation?: boolean;
};
export type AgentKeyMutationInput = { type: 'agent.key'; accountId: string } & (
  | ({ action: 'create'; workspaceId: string } & KeyDetails)
  | ({ action: 'update'; keyId: string } & KeyDetails)
  | ({ action: 'revoke'; keyId: string } & AgentKeyAudience)
  | { action: 'revoke-created-workspace'; keyId: string; workspaceId: string }
  | {
      action: 'membership-delegation';
      targetAccountId: string;
      workspaceId: string;
      enabled: boolean;
      managedSpaceIds?: string[];
    }
  | { action: 'policy'; workspaceId: string; enabled: boolean }
  | { action: 'claim'; keyId: string }
  | {
      action: 'management-create';
      workspaceId: string | null;
      name: string;
      expiresAt: string;
      purpose?: 'access' | 'membership' | 'backup-status';
    }
  | ({ action: 'management-revoke'; keyId: string } & AgentKeyAudience)
);
export type AgentKeyMutationOutput = { key?: AgentKey; token?: string };
declare module '@colanode/client/mutations' {
  interface MutationMap {
    'agent.key': {
      input: AgentKeyMutationInput;
      output: AgentKeyMutationOutput;
    };
  }
}
