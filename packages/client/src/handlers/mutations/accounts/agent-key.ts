import { z } from 'zod/v4';

import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type AgentKeyMutationInput,
  type AgentKeyMutationOutput,
} from '@colanode/client/mutations';
import {
  agentKeyPath,
  agentKeySchema,
  managementKeyPath,
  membershipDelegationPath,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';

export class AgentKeyMutationHandler implements MutationHandler<AgentKeyMutationInput> {
  constructor(private readonly app: AppService) {}
  async handleMutation(
    input: AgentKeyMutationInput
  ): Promise<AgentKeyMutationOutput> {
    const account = this.app.getAccount(input.accountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    const options = { retry: 0, timeout: 8000 };
    const own = agentKeyPath({ audience: 'own' });
    try {
      if (input.action === 'membership-delegation') {
        await account.client.put(membershipDelegationPath + '/', {
          ...options,
          json: {
            accountId: input.targetAccountId,
            workspaceId: input.workspaceId,
            enabled: input.enabled,
            managedSpaceIds: input.managedSpaceIds,
          },
        });
        return {};
      }
      if (input.action === 'claim' || input.action === 'management-create') {
        const response =
          input.action === 'claim'
            ? await account.client
                .post(
                  own + '/' + encodeURIComponent(input.keyId) + '/claim',
                  options
                )
                .json()
            : await account.client
                .post('v1/accounts/agent-management-keys/', {
                  ...options,
                  json: {
                    workspaceId: input.workspaceId,
                    name: input.name,
                    expiresAt: input.expiresAt,
                    purpose: input.purpose,
                  },
                })
                .json();
        return { token: z.object({ token: z.string() }).parse(response).token };
      }
      if (input.action === 'management-revoke') {
        await account.client.delete(
          managementKeyPath(input) + '/' + encodeURIComponent(input.keyId),
          options
        );
        return {};
      }
      if (input.action === 'revoke-created-workspace') {
        await account.client.delete(
          own +
            '/' +
            encodeURIComponent(input.keyId) +
            '/created-workspaces/' +
            encodeURIComponent(input.workspaceId),
          options
        );
        return {};
      }
      if (input.action === 'create') {
        const { workspaceId, name, scopes, expiresAt } = input;
        const response = await account.client
          .post(own + '/', {
            ...options,
            json: {
              workspaceId,
              name,
              scopes,
              expiresAt,
              allowWorkspaceCreation: input.allowWorkspaceCreation,
              allowSpaceCreation: input.allowSpaceCreation,
            },
          })
          .json();
        const key = agentKeySchema
          .extend({ token: z.string() })
          .parse(response);
        const { token, ...metadata } = key;
        return { key: metadata, token };
      }
      if (input.action === 'update') {
        const { keyId, name, scopes, expiresAt } = input;
        const response = await account.client
          .patch(own + '/' + encodeURIComponent(keyId), {
            ...options,
            json: {
              name,
              scopes,
              expiresAt,
              allowWorkspaceCreation: input.allowWorkspaceCreation,
              allowSpaceCreation: input.allowSpaceCreation,
            },
          })
          .json();
        return { key: agentKeySchema.parse(response) };
      }
      if (input.action === 'policy') {
        await account.client.patch(
          agentKeyPath({
            audience: 'workspace',
            workspaceId: input.workspaceId,
          }) + '/policy',
          { ...options, json: { enabled: input.enabled } }
        );
        return {};
      }
      await account.client.delete(
        agentKeyPath(input) + '/' + encodeURIComponent(input.keyId),
        options
      );
      return {};
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
