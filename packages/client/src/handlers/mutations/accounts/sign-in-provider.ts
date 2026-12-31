import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type SignInProviderChange,
  type SignInProviderChangeMutationInput,
  type SignInProviderConfirmMutationInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
import { providerConfirmOutputSchema } from '@colanode/core';

const OWN = 'v1/accounts/sign-in-provider';
const ADMIN = 'v1/accounts/server-administration/sign-in-provider';

const targets: Record<
  SignInProviderChange['action'],
  { url: string; method: 'post' | 'put' }
> = {
  draft: { url: `${ADMIN}/draft`, method: 'post' },
  activate: { url: `${ADMIN}/activate`, method: 'post' },
  policy: { url: `${ADMIN}/policy`, method: 'put' },
  disconnect: { url: `${ADMIN}/disconnect`, method: 'post' },
  approve: { url: `${ADMIN}/requests/approve`, method: 'post' },
  decline: { url: `${ADMIN}/requests/decline`, method: 'post' },
  link: { url: `${OWN}/link`, method: 'post' },
};

const send = async (
  app: AppService,
  accountId: string,
  { url, method }: { url: string; method: 'post' | 'put' },
  json: object
) => {
  const account = app.getAccount(accountId);
  if (!account)
    throw new MutationError(
      MutationErrorCode.AccountNotFound,
      'Sign in first.'
    );
  try {
    return await account.client(url, {
      method,
      json,
      retry: 0,
      timeout: 15_000,
    });
  } catch (error) {
    const apiError = await parseApiError(error);
    throw new MutationError(MutationErrorCode.ApiError, apiError.message);
  }
};

export class SignInProviderChangeMutationHandler implements MutationHandler<SignInProviderChangeMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(input: SignInProviderChangeMutationInput) {
    const { action, ...json } = input.change;
    await send(this.app, input.accountId, targets[action], json);
    return { success: true };
  }
}

export class SignInProviderConfirmMutationHandler implements MutationHandler<SignInProviderConfirmMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation({
    type: _type,
    accountId,
    ...json
  }: SignInProviderConfirmMutationInput) {
    const response = await send(
      this.app,
      accountId,
      { url: `${OWN}/confirm`, method: 'post' },
      json
    );
    return providerConfirmOutputSchema.parse(await response.json());
  }
}
