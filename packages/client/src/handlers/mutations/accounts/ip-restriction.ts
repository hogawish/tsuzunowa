import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  type IpRestrictionChangeMutationInput,
  type IpRestrictionFinishMutationInput,
  MutationError,
  MutationErrorCode,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
import { ipRestrictionResultSchema } from '@colanode/core';

const path = 'v1/accounts/server-administration/ip-restriction/';

const getAccount = (app: AppService, accountId: string) => {
  const account = app.getAccount(accountId);
  if (!account)
    throw new MutationError(
      MutationErrorCode.AccountNotFound,
      'Sign in first.'
    );
  return account;
};

const fail = async (error: unknown): Promise<never> => {
  const apiError = await parseApiError(error);
  throw new MutationError(MutationErrorCode.ApiError, apiError.message);
};

export class IpRestrictionChangeMutationHandler implements MutationHandler<IpRestrictionChangeMutationInput> {
  constructor(private readonly app: AppService) {}
  async handleMutation({
    type: _type,
    accountId,
    ...json
  }: IpRestrictionChangeMutationInput) {
    const account = getAccount(this.app, accountId);
    try {
      const raw = await account.client
        .put(path, { json, retry: 0, timeout: 15_000 })
        .json();
      return ipRestrictionResultSchema.parse(raw);
    } catch (error) {
      return fail(error);
    }
  }
}

export class IpRestrictionFinishMutationHandler implements MutationHandler<IpRestrictionFinishMutationInput> {
  constructor(private readonly app: AppService) {}
  async handleMutation(input: IpRestrictionFinishMutationInput) {
    const account = getAccount(this.app, input.accountId);
    // The open connection is older than the change. Only a new one shows that
    // this device still gets in.
    if (input.keep && !(await account.socket.testConnection(10_000))) {
      const wait = account.socket.waitUntil - Date.now();
      throw new MutationError(
        MutationErrorCode.ApiError,
        wait > 0
          ? `The server asked this device to wait before it opens a new live connection. Try again in ${Math.ceil(wait / 1000)} seconds, or undo the change.`
          : 'This device could not open a new live connection with these settings. Try again, or undo the change.'
      );
    }
    try {
      const raw = await account.client
        .post(`${path}${input.keep ? 'confirm' : 'undo'}`, {
          json: { expectedVersion: input.expectedVersion },
          retry: 0,
          timeout: 8000,
        })
        .json();
      return ipRestrictionResultSchema.parse(raw);
    } catch (error) {
      return fail(error);
    }
  }
}
