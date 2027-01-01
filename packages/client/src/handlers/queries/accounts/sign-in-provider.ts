import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  OwnSignInProviderQueryInput,
  SignInProviderPreviewQueryInput,
  SignInProviderQueryInput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import {
  type OwnProviderLink,
  ownProviderLinkSchema,
  type ProviderPreview,
  type SignInProviderOverview,
} from '@colanode/core';

const OWN = 'v1/accounts/sign-in-provider';
const ADMIN = 'v1/accounts/server-administration/sign-in-provider';
const options = { retry: 0, timeout: 8000 };

const getClient = (app: AppService, accountId: string) => {
  const account = app.getAccount(accountId);
  if (!account) throw new Error('Sign in first.');
  return account.client;
};

export class SignInProviderQueryHandler implements QueryHandler<SignInProviderQueryInput> {
  constructor(private readonly app: AppService) {}

  async checkForChanges() {
    return { hasChanges: false };
  }

  handleQuery({ accountId }: SignInProviderQueryInput) {
    return getClient(this.app, accountId)
      .get(ADMIN, options)
      .json<SignInProviderOverview>();
  }
}

export class OwnSignInProviderQueryHandler implements QueryHandler<OwnSignInProviderQueryInput> {
  constructor(private readonly app: AppService) {}

  async checkForChanges() {
    return { hasChanges: false };
  }

  async handleQuery({
    accountId,
  }: OwnSignInProviderQueryInput): Promise<OwnProviderLink> {
    return ownProviderLinkSchema.parse(
      await getClient(this.app, accountId).get(OWN, options).json()
    );
  }
}

export class SignInProviderPreviewQueryHandler implements QueryHandler<SignInProviderPreviewQueryInput> {
  constructor(private readonly app: AppService) {}

  async checkForChanges() {
    return { hasChanges: false };
  }

  handleQuery({
    type: _type,
    accountId,
    ...json
  }: SignInProviderPreviewQueryInput) {
    return getClient(this.app, accountId)
      .post(`${ADMIN}/preview`, { ...options, json })
      .json<ProviderPreview>();
  }
}
