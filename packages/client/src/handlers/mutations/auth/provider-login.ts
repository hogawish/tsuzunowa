import { AuthMutationHandlerBase } from '@colanode/client/handlers/mutations/auth/base';
import { parseApiError } from '@colanode/client/lib/ky';
import { describeReauthenticationRefusal } from '@colanode/client/lib/reauthentication-refusal';
import { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  ProviderLinkAskMutationInput,
  ProviderLoginMutationInput,
} from '@colanode/client/mutations';
import { AppService } from '@colanode/client/services/app-service';
import { ProviderSignInOutput } from '@colanode/core';

const paths = {
  ticket: 'provider/complete',
  link: 'provider/link',
  'operator-link': 'operator-link',
};

export class ProviderLinkAskMutationHandler implements MutationHandler<ProviderLinkAskMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation({ server: domain, link }: ProviderLinkAskMutationInput) {
    const server = this.app.getServer(domain);
    if (!server)
      throw new MutationError(
        MutationErrorCode.ServerNotFound,
        `Server ${domain} was not found! Try using a different server.`
      );
    try {
      await this.app.client.post(
        `${server.httpBaseUrl}/v1/auth/provider/link/ask`,
        { json: { link }, retry: 0 }
      );
      return { success: true };
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}

export class ProviderLoginMutationHandler
  extends AuthMutationHandlerBase
  implements MutationHandler<ProviderLoginMutationInput>
{
  async handleMutation(
    input: ProviderLoginMutationInput
  ): Promise<ProviderSignInOutput> {
    const server = this.app.getServer(input.server);
    if (!server)
      throw new MutationError(
        MutationErrorCode.ServerNotFound,
        `Server ${input.server} was not found! Try using a different server.`
      );

    try {
      const revision = this.captureSessionRevision();
      const { type, ...json } = input.proof;
      const response = await this.app.client
        .post(`${server.httpBaseUrl}/v1/auth/${paths[type]}`, {
          json,
          // The proof works once. Sending it again would only hide the answer.
          retry: 0,
          timeout: 30_000,
        })
        .json<ProviderSignInOutput>();
      if (response.type === 'link') return response;

      if (input.accountId) {
        const account = this.app.getAccount(input.accountId);
        if (!account || account.server.domain !== server.domain)
          throw new MutationError(
            MutationErrorCode.AccountLoginFailed,
            describeReauthenticationRefusal(
              account ? 'server-mismatch' : 'account-not-loaded',
              { savedAccountId: input.accountId }
            )
          );
        await this.handleRestoreSession(account, response, revision);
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
