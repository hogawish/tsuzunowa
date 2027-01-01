import type { MutationHandler } from '@colanode/client/lib/types';
import type {
  ConnectionWakeMutationInput,
  ConnectionWakeMutationOutput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

export class ConnectionWakeMutationHandler implements MutationHandler<ConnectionWakeMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation({
    reason,
  }: ConnectionWakeMutationInput): Promise<ConnectionWakeMutationOutput> {
    for (const account of this.app.getAccounts()) account.socket.wake(reason);
    return { success: true };
  }
}
