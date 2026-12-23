import { AuthMutationHandlerBase } from '@colanode/client/handlers/mutations/auth/base';
import { parseApiError } from '@colanode/client/lib/ky';
import {
  describeReauthenticationRefusal,
  ReauthenticationRefusal,
} from '@colanode/client/lib/reauthentication-refusal';
import { MutationHandler } from '@colanode/client/lib/types';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import { EmailLoginMutationInput } from '@colanode/client/mutations/auth/email-login';
import { AppService } from '@colanode/client/services/app-service';
import { EmailLoginInput, LoginOutput } from '@colanode/core';

export class EmailLoginMutationHandler
  extends AuthMutationHandlerBase
  implements MutationHandler<EmailLoginMutationInput>
{
  constructor(appService: AppService) {
    super(appService);
  }

  async handleMutation(input: EmailLoginMutationInput): Promise<LoginOutput> {
    const server = this.app.getServer(input.server);

    if (!server) {
      throw new MutationError(
        MutationErrorCode.ServerNotFound,
        `Server ${input.server} was not found! Try using a different server.`
      );
    }

    try {
      const revision = this.captureSessionRevision();
      const body: EmailLoginInput = {
        email: input.email,
        password: input.password,
      };

      const response = await this.app.client
        .post(`${server.httpBaseUrl}/v1/auth/email/login`, {
          json: body,
        })
        .json<LoginOutput>();

      if (input.accountId) {
        const savedAccountId = input.accountId;
        const account = this.app.getAccount(savedAccountId);
        const refuse = (reason: ReauthenticationRefusal) =>
          new MutationError(
            MutationErrorCode.AccountLoginFailed,
            describeReauthenticationRefusal(reason, {
              savedAccountId,
              serverAccountId:
                response.type === 'success' ? response.account.id : undefined,
            })
          );

        if (response.type !== 'success') throw refuse('verification-required');
        if (!account) throw refuse('account-not-loaded');
        if (account.server.domain !== server.domain) {
          throw refuse('server-mismatch');
        }
        if (response.account.id !== account.id) {
          throw refuse('account-id-mismatch');
        }
        await this.handleRestoreSession(account, response, revision);
        return response;
      }

      if (response.type === 'verify') {
        return response;
      }

      await this.handleLoginSuccess(response, server, revision);

      return response;
    } catch (error) {
      if (error instanceof MutationError) throw error;
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
