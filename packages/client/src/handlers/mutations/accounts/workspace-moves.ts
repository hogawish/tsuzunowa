import { HTTPError } from 'ky';

import { eventBus } from '@colanode/client/lib/event-bus';
import { parseApiError } from '@colanode/client/lib/ky';
import { mapWorkspace } from '@colanode/client/lib/mappers';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type WorkspaceMoveMutationInput,
  type WorkspaceMoveMutationOutput,
} from '@colanode/client/mutations';
import { removeWorkspaceFromDevice } from '@colanode/client/services/accounts/account-removal';
import { addWorkspaceToDevice } from '@colanode/client/services/accounts/account-workspace';
import type { AppService } from '@colanode/client/services/app-service';
import {
  workspaceMoveOutputSchema,
  type WorkspaceMoveStart,
  type WorkspaceOutput,
  WorkspaceStatus,
} from '@colanode/core';

export class WorkspaceMoveMutationHandler implements MutationHandler<WorkspaceMoveMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(
    input: WorkspaceMoveMutationInput
  ): Promise<WorkspaceMoveMutationOutput> {
    const account = this.app.getAccount(input.accountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    const post = (path: string, json?: WorkspaceMoveStart) =>
      account.client.post(`v1/accounts/workspace-moves${path}`, {
        json,
        retry: 0,
        timeout: 30_000,
      });
    const id = encodeURIComponent(input.moveId);
    try {
      if (input.action === 'cancel') {
        await post(`/${id}/cancel`);
        await this.forget(input.accountId);
        return { state: 'gone' };
      }
      const answer =
        input.action === 'open'
          ? post(`/${id}/open`)
          : post('', {
              moveId: input.moveId,
              sourceId: input.sourceId,
              name: input.name,
              requestId: input.requestId,
              items: input.items,
              bytes: input.bytes,
              ...(input.resume && { resume: true }),
            });
      const { workspace } = workspaceMoveOutputSchema.parse(
        await answer.json()
      );
      if (!(await addWorkspaceToDevice(this.app, workspace)))
        await this.update(workspace);
      return {
        state: 'ready',
        workspaceId: workspace.id,
        userId: workspace.user.id,
      };
    } catch (error) {
      const { message } = await parseApiError(error);
      const status = error instanceof HTTPError ? error.response.status : 0;
      if (status === 404) {
        await this.forget(input.accountId);
        return { state: 'gone' };
      }
      if (status === 403 || status === 409)
        return { state: 'refused', message };
      throw new MutationError(MutationErrorCode.ApiError, message);
    }
  }

  private async update(output: WorkspaceOutput) {
    const row = await this.app.database
      .updateTable('workspaces')
      .returningAll()
      .set({ status: output.status, name: output.name })
      .where('user_id', '=', output.user.id)
      .executeTakeFirst();
    if (!row) return;
    const workspace = mapWorkspace(row);
    await this.app.initWorkspace(row);
    await this.app.getWorkspace(row.user_id)?.updateWorkspace(workspace);
    eventBus.publish({ type: 'workspace.updated', workspace });
  }

  /** There is at most one, as moves go one after the other. */
  private async forget(accountId: string) {
    const rows = await this.app.database
      .selectFrom('workspaces')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('status', '=', WorkspaceStatus.Moving)
      .execute();
    for (const row of rows) await removeWorkspaceFromDevice(this.app, row);
  }
}
