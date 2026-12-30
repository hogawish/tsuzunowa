import { SelectUser } from '@colanode/client/databases/workspace';
import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib';
import { mapUser } from '@colanode/client/lib/mappers';
import { UserSearchQueryInput } from '@colanode/client/queries/users/user-search';
import { Event } from '@colanode/client/types/events';
import { User } from '@colanode/client/types/users';
import { UserStatus } from '@colanode/core';

export class UserSearchQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<UserSearchQueryInput>
{
  public async handleQuery(input: UserSearchQueryInput): Promise<User[]> {
    const rows =
      input.searchQuery.length > 0
        ? await this.searchUsers(input)
        : await this.fetchUsers(input);

    return this.buildUserNodes(rows);
  }

  public async checkForChanges(
    event: Event,
    input: UserSearchQueryInput,
    _: User[]
  ): Promise<ChangeCheckResult<UserSearchQueryInput>> {
    if (
      event.type === 'workspace.deleted' &&
      event.workspace.userId === input.userId
    ) {
      return {
        hasChanges: true,
        result: [],
      };
    }

    if (
      event.type === 'user.created' &&
      event.workspace.userId === input.userId
    ) {
      const newResult = await this.handleQuery(input);
      return {
        hasChanges: true,
        result: newResult,
      };
    }

    if (
      event.type === 'user.updated' &&
      event.workspace.userId === input.userId
    ) {
      const newResult = await this.handleQuery(input);
      return {
        hasChanges: true,
        result: newResult,
      };
    }

    if (
      event.type === 'user.deleted' &&
      event.workspace.userId === input.userId
    ) {
      const newResult = await this.handleQuery(input);
      return {
        hasChanges: true,
        result: newResult,
      };
    }

    return {
      hasChanges: false,
    };
  }

  private async searchUsers(
    input: UserSearchQueryInput
  ): Promise<SelectUser[]> {
    const workspace = this.getWorkspace(input.userId);
    const exclude = input.exclude ?? [];

    const pattern = `%${input.searchQuery}%`;
    let queryBuilder = workspace.database
      .selectFrom('users')
      .selectAll()
      .where((eb) =>
        input.forInvitation
          ? eb.or([
              eb('name', 'like', pattern),
              eb('custom_name', 'like', pattern),
              eb('email', 'like', pattern),
            ])
          : eb('name', 'like', pattern)
      );

    if (input.forInvitation) {
      queryBuilder = queryBuilder
        .where('status', '=', UserStatus.Active)
        .where('role', '!=', 'none');
    }

    if (exclude.length > 0) {
      queryBuilder = queryBuilder.where('id', 'not in', exclude);
    }

    const rows = await queryBuilder.execute();
    return rows;
  }

  private async fetchUsers(input: UserSearchQueryInput): Promise<SelectUser[]> {
    const workspace = this.getWorkspace(input.userId);

    const exclude = input.exclude ?? [];
    let queryBuilder = workspace.database
      .selectFrom('users')
      .where('id', 'not in', exclude)
      .selectAll();

    if (input.forInvitation) {
      queryBuilder = queryBuilder
        .where('status', '=', UserStatus.Active)
        .where('role', '!=', 'none');
    }

    return queryBuilder.execute();
  }

  private buildUserNodes = (rows: SelectUser[]): User[] => {
    return rows.map((row) => mapUser(row));
  };
}
