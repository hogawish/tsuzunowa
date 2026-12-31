import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib/types';
import {
  AccountUnsentChanges,
  AccountUnsentChangesQueryInput,
} from '@colanode/client/queries/accounts/account-unsent-changes';
import { AppService } from '@colanode/client/services/app-service';
import { UploadStatus } from '@colanode/client/types/files';

export class AccountUnsentChangesQueryHandler implements QueryHandler<AccountUnsentChangesQueryInput> {
  private readonly app: AppService;

  constructor(app: AppService) {
    this.app = app;
  }

  public async handleQuery(
    input: AccountUnsentChangesQueryInput
  ): Promise<AccountUnsentChanges | null> {
    const rows = await this.app.database
      .selectFrom('workspaces')
      .select('user_id')
      .where('account_id', '=', input.accountId)
      .execute();

    const total = { edits: 0, files: 0, values: 0 };
    for (const row of rows) {
      const workspace = this.app.getWorkspace(row.user_id);
      if (!workspace) return null;

      // Read and seen markers are queued too, but they are not edits.
      const edits = await workspace.database
        .selectFrom('mutations')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('type', 'not in', [
          'node.interaction.seen',
          'node.interaction.opened',
        ])
        .executeTakeFirstOrThrow();
      const files = await workspace.database
        .selectFrom('uploads')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('status', '!=', UploadStatus.Completed)
        .executeTakeFirstOrThrow();
      const values = await workspace.database
        .selectFrom('kept_values')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('node_id', 'in', (eb) => eb.selectFrom('nodes').select('id'))
        .executeTakeFirstOrThrow();

      total.edits += Number(edits.count);
      total.files += Number(files.count);
      total.values += Number(values.count);
    }

    return total;
  }

  public async checkForChanges(): Promise<
    ChangeCheckResult<AccountUnsentChangesQueryInput>
  > {
    return { hasChanges: false };
  }
}
