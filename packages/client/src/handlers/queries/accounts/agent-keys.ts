import { z } from 'zod/v4';

import type { QueryHandler } from '@colanode/client/lib/types';
import {
  agentEventSchema,
  agentKeyPath,
  agentKeySchema,
  managementKeySchema,
  managementKeyPath,
  eligibleSpaceSchema,
  type AgentKeysQueryInput,
  type AgentKeysQueryOutput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';

export class AgentKeysQueryHandler implements QueryHandler<AgentKeysQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(input: AgentKeysQueryInput): Promise<AgentKeysQueryOutput> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    const options = { retry: 0, timeout: 8000 };
    if (input.operation === 'management') {
      const raw = await account.client
        .get(managementKeyPath(input) + '/', options)
        .json();
      return {
        operation: 'management',
        keys: z.array(managementKeySchema).parse(raw),
      };
    }
    if (input.operation === 'management-capability') {
      const raw = await account.client
        .get(
          'v1/accounts/agent-management-keys/capabilities/' +
            encodeURIComponent(input.workspaceId),
          options
        )
        .json();
      const capabilities = z
        .object({ workspace: z.boolean(), server: z.boolean() })
        .parse(raw);
      return { operation: 'management-capability', ...capabilities };
    }
    if (input.operation === 'eligible') {
      const raw = await account.client
        .get(
          'v1/accounts/agent-keys/eligible-spaces/' +
            encodeURIComponent(input.workspaceId),
          options
        )
        .json();
      return {
        operation: 'eligible',
        spaces: z.array(eligibleSpaceSchema).parse(raw),
      };
    }
    if (input.operation === 'policy') {
      const raw = await account.client
        .get(
          agentKeyPath({
            audience: 'workspace',
            workspaceId: input.workspaceId,
          }) + '/policy',
          options
        )
        .json();
      return {
        operation: 'policy',
        enabled: z.object({ agent_access_enabled: z.boolean() }).parse(raw)
          .agent_access_enabled,
      };
    }
    if (input.operation === 'events') {
      const raw = await account.client
        .get(
          agentKeyPath({ audience: 'server' }) +
            '/' +
            encodeURIComponent(input.keyId) +
            '/events',
          options
        )
        .json();
      return {
        operation: 'events',
        events: z.array(agentEventSchema).parse(raw),
      };
    }
    const raw = await account.client
      .get(agentKeyPath(input) + '/', {
        ...options,
        searchParams: input.after ? { after: input.after } : undefined,
      })
      .json();
    return { operation: 'list', keys: z.array(agentKeySchema).parse(raw) };
  }
}
