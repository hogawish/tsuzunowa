import { parseApiError } from '@colanode/client/lib/ky';
import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  IpRestrictionPreviewQueryInput,
  IpRestrictionQueryInput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import {
  type IpRestrictionPreview,
  ipRestrictionPreviewSchema,
  type IpRestrictionSettings,
  ipRestrictionSettingsSchema,
} from '@colanode/core';

const path = 'v1/accounts/server-administration/ip-restriction/';

export class IpRestrictionQueryHandler implements QueryHandler<IpRestrictionQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(
    input: IpRestrictionQueryInput
  ): Promise<IpRestrictionSettings> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    const raw = await account.client
      .get(path, {
        retry: 0,
        timeout: 8000,
        searchParams: input.before ? { before: input.before } : undefined,
      })
      .json();
    return ipRestrictionSettingsSchema.parse(raw);
  }
}

export class IpRestrictionPreviewQueryHandler implements QueryHandler<IpRestrictionPreviewQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(
    input: IpRestrictionPreviewQueryInput
  ): Promise<IpRestrictionPreview> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    try {
      const raw = await account.client
        .post(`${path}preview`, {
          json: { ranges: input.ranges },
          retry: 0,
          timeout: 15_000,
        })
        .json();
      return ipRestrictionPreviewSchema.parse(raw);
    } catch (error) {
      throw new Error((await parseApiError(error)).message);
    }
  }
}
