import { SelectWorkspace } from '@colanode/client/databases/app';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib';
import { mapWorkspace } from '@colanode/client/lib/mappers';
import { WorkspaceListQueryInput } from '@colanode/client/queries/workspaces/workspace-list';
import { AppService } from '@colanode/client/services/app-service';
import { Event } from '@colanode/client/types/events';
import { Workspace } from '@colanode/client/types/workspaces';

export class WorkspaceListQueryHandler implements QueryHandler<WorkspaceListQueryInput> {
  private readonly app: AppService;

  constructor(app: AppService) {
    this.app = app;
  }

  public async handleQuery(): Promise<Workspace[]> {
    const rows = await this.fetchWorkspaces();
    const adopted = this.app
      .getAdoptedWorkspaces()
      .map(({ workspace }) => ({ ...workspace, localAvailable: true }));
    return rows
      .map(
        (row): Workspace => ({
          ...mapWorkspace(row),
          localAvailable: this.app.getWorkspace(row.user_id) !== null,
        })
      )
      .concat(adopted);
  }

  public async checkForChanges(
    event: Event,
    input: WorkspaceListQueryInput,
    output: Workspace[]
  ): Promise<ChangeCheckResult<WorkspaceListQueryInput>> {
    if (
      event.type === 'workspace.created' ||
      event.type === 'workspace.updated'
    ) {
      const updated = { ...event.workspace, localAvailable: true };
      const exists = output.some((item) => item.userId === updated.userId);
      return {
        hasChanges: true,
        result: exists
          ? output.map((item) =>
              item.userId === updated.userId ? updated : item
            )
          : [...output, updated],
      };
    }

    if (event.type === 'workspace.deleted') {
      const activeWorkspaces = output.filter(
        (workspace) => workspace.userId !== event.workspace.userId
      );

      return {
        hasChanges: true,
        result: activeWorkspaces,
      };
    }

    return {
      hasChanges: false,
    };
  }

  private async fetchWorkspaces(): Promise<SelectWorkspace[]> {
    const workspaces = await this.app.database
      .selectFrom('workspaces')
      .selectAll()
      .execute();

    return workspaces;
  }
}
