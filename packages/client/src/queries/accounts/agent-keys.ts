import { z } from 'zod/v4';

export const agentScopeSchema = z.record(z.string(), z.enum(['read', 'write']));
export const agentKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  account_id: z.string(),
  workspace_id: z.string(),
  scopes: agentScopeSchema,
  allow_workspace_creation: z.boolean().default(false),
  allow_space_creation: z.boolean().default(false),
  created_workspace_scopes: z.record(z.string(), agentScopeSchema).default({}),
  primary_scope_revoked_at: z.iso.datetime().nullable().default(null),
  claimed_at: z.iso.datetime().nullable(),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  revoked_at: z.iso.datetime().nullable(),
  last_used_at: z.iso.datetime().nullable(),
});
export const managementKeySchema = agentKeySchema
  .omit({
    scopes: true,
    claimed_at: true,
    allow_workspace_creation: true,
    allow_space_creation: true,
    created_workspace_scopes: true,
    primary_scope_revoked_at: true,
  })
  .extend({
    workspace_id: z.string().nullable(),
    purpose: z
      .enum(['access', 'membership', 'backup-status'])
      .default('access'),
  });
export type ManagementKey = z.infer<typeof managementKeySchema>;
export type AgentKey = z.infer<typeof agentKeySchema>;
export const eligibleSpaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  write: z.boolean(),
});
export const agentEventSchema = z.object({
  id: z.string(),
  action: z.string(),
  actor_account_id: z.string(),
  created_at: z.iso.datetime(),
});
export const membershipDelegationSchema = z.object({
  account_id: z.string(),
  workspace_id: z.string(),
  enabled: z.boolean(),
  managed_space_ids: z.array(z.string()).default([]),
  changed_by: z.string(),
  changed_at: z.iso.datetime(),
  account_name: z.string(),
  workspace_name: z.string(),
});
export type MembershipDelegation = z.infer<typeof membershipDelegationSchema>;
export const membershipManagedSpaceSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export const membershipTargetSchema = z.object({
  account_id: z.string(),
  account_name: z.string(),
  workspace_id: z.string(),
  workspace_name: z.string(),
  role: z.string(),
});
export const membershipDelegationPath =
  'v1/accounts/server-administration/agent-membership-delegations';
export type AgentKeyAudience =
  | { audience: 'own' | 'server' }
  | { audience: 'workspace'; workspaceId: string };
export const agentKeyPath = (input: AgentKeyAudience) => {
  if (input.audience === 'workspace')
    return `v1/workspaces/${encodeURIComponent(input.workspaceId)}/agent-keys`;
  return input.audience === 'server'
    ? 'v1/accounts/server-administration/agent-keys'
    : 'v1/accounts/agent-keys';
};

export const managementKeyPath = (input: AgentKeyAudience) => {
  if (input.audience === 'workspace')
    return `v1/workspaces/${encodeURIComponent(input.workspaceId)}/management-keys`;
  return input.audience === 'server'
    ? 'v1/accounts/server-administration/management-keys'
    : 'v1/accounts/agent-management-keys';
};
export type AgentKeysQueryInput = { type: 'agent.keys'; accountId: string } & (
  | ({ operation: 'list'; after?: string } & AgentKeyAudience)
  | { operation: 'eligible'; workspaceId: string }
  | { operation: 'policy'; workspaceId: string }
  | { operation: 'events'; keyId: string }
  | { operation: 'membership-delegations' }
  | { operation: 'membership-target'; email: string }
  | { operation: 'membership-managed-spaces'; workspaceId: string }
  | ({ operation: 'management' } & AgentKeyAudience)
  | { operation: 'management-capability'; workspaceId: string }
);
export type AgentKeysQueryOutput =
  | { operation: 'list'; keys: AgentKey[] }
  | { operation: 'eligible'; spaces: z.infer<typeof eligibleSpaceSchema>[] }
  | { operation: 'policy'; enabled: boolean }
  | { operation: 'events'; events: z.infer<typeof agentEventSchema>[] }
  | { operation: 'membership-delegations'; delegations: MembershipDelegation[] }
  | {
      operation: 'membership-target';
      memberships: z.infer<typeof membershipTargetSchema>[];
    }
  | {
      operation: 'membership-managed-spaces';
      spaces: z.infer<typeof membershipManagedSpaceSchema>[];
    }
  | { operation: 'management'; keys: ManagementKey[] }
  | {
      operation: 'management-capability';
      workspace: boolean;
      server: boolean;
      membership: boolean;
      /** Whether this server has a backup status to show. */
      backups: boolean;
    };

declare module '@colanode/client/queries' {
  interface QueryMap {
    'agent.keys': { input: AgentKeysQueryInput; output: AgentKeysQueryOutput };
  }
}
