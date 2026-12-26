import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type SpaceInvitation,
  type SpaceInvitationInput,
  type SpaceInvitationOutput,
} from '@colanode/client/mutations';

export class SpaceInvitationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<SpaceInvitationInput>
{
  async handleMutation(
    input: SpaceInvitationInput
  ): Promise<SpaceInvitationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const client = workspace.account.client;
    const path = `v1/workspaces/${workspace.workspaceId}/space-invitations/${encodeURIComponent(input.spaceId)}`;

    try {
      switch (input.action) {
        case 'list': {
          const { invitations } = await client
            .get(path)
            .json<{ invitations: SpaceInvitation[] }>();
          return { action: 'list', invitations };
        }
        case 'invite': {
          const { token } = await client
            .post(path, {
              json: {
                email: input.email,
                role: input.role,
                direct: input.direct,
              },
            })
            .json<{ token?: string }>();
          return { action: 'invite', token };
        }
        case 'cancel':
          await client.delete(path, { json: { email: input.email } });
          return { action: 'cancel' };
      }
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
