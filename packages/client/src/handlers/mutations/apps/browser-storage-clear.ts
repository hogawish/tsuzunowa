import { MutationHandler } from '@colanode/client/lib/types';
import {
  BrowserStorageClearMutationInput,
  BrowserStorageClearMutationOutput,
} from '@colanode/client/mutations';
import { AppService } from '@colanode/client/services/app-service';

export class BrowserStorageClearMutationHandler implements MutationHandler<BrowserStorageClearMutationInput> {
  constructor(private readonly app: AppService) {}

  public async handleMutation(): Promise<BrowserStorageClearMutationOutput> {
    this.app.storage.startClear();
    return { success: true };
  }
}
