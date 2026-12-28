import { QueryHandler } from '@colanode/client/lib/types';
import { BrowserStorageUsageQueryInput } from '@colanode/client/queries';
import { AppService } from '@colanode/client/services/app-service';
import { BrowserStorageUsage } from '@colanode/client/types/storage';

export class BrowserStorageUsageQueryHandler implements QueryHandler<BrowserStorageUsageQueryInput> {
  constructor(private readonly app: AppService) {}

  public handleQuery(): Promise<BrowserStorageUsage> {
    return this.app.storage.getUsage();
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}
