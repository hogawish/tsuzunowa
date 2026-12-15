import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type PageInvitationAcceptInput,
  type PageInvitationAcceptOutput,
  type SpaceInvitationAcceptInput,
  type SpaceInvitationAcceptOutput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

const acceptInvitation = async <T>(
  app: AppService,
  input: PageInvitationAcceptInput | SpaceInvitationAcceptInput,
  path: string
): Promise<T> => {
  const account = app.getAccount(input.accountId);
  if (!account || account.server.domain !== input.server) {
    throw new MutationError(
      MutationErrorCode.AccountNotFound,
      'Sign in to the server that issued the invitation.'
    );
  }
  try {
    const result = await account.client
      .post(path, {
        json: { token: input.token },
      })
      .json<T>();
    await account.sync();
    return result;
  } catch (error) {
    const apiError = await parseApiError(error);
    throw new MutationError(MutationErrorCode.ApiError, apiError.message);
  }
};

export class PageInvitationAcceptHandler implements MutationHandler<PageInvitationAcceptInput> {
  constructor(private readonly app: AppService) {}

  handleMutation(
    input: PageInvitationAcceptInput
  ): Promise<PageInvitationAcceptOutput> {
    return acceptInvitation(
      this.app,
      input,
      'v1/workspaces/page-invitations/accept'
    );
  }
}

export class SpaceInvitationAcceptHandler implements MutationHandler<SpaceInvitationAcceptInput> {
  constructor(private readonly app: AppService) {}

  handleMutation(
    input: SpaceInvitationAcceptInput
  ): Promise<SpaceInvitationAcceptOutput> {
    return acceptInvitation(
      this.app,
      input,
      'v1/workspaces/space-invitations/accept'
    );
  }
}
