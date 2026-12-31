import {
  canSeeEmailAddresses,
  hideContactDetails,
  SynchronizerOutputMessage,
  SyncUserData,
  SyncUsersInput,
  type WorkspaceRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { SelectUser } from '@colanode/server/data/schema';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('user-synchronizer');

export class UserSynchronizer extends BaseSynchronizer<SyncUsersInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncUsersInput> | null> {
    const users = await this.fetchUsers();
    if (users.length === 0) {
      return null;
    }

    return this.buildMessage(users, await this.canSeeEmailAddresses());
  }

  public async fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<SyncUsersInput> | null> {
    if (!this.acceptsEvent(event)) {
      return null;
    }

    const users = await this.fetchUsers();
    if (users.length === 0) {
      return null;
    }

    return this.buildMessage(users, await this.canSeeEmailAddresses());
  }

  // Read for every batch: a connection outlives a change of role.
  private async canSeeEmailAddresses(): Promise<boolean> {
    const viewer = await database
      .selectFrom('users')
      .select('role')
      .where('id', '=', this.user.userId)
      .where('workspace_id', '=', this.user.workspaceId)
      .executeTakeFirst();
    return canSeeEmailAddresses(viewer?.role as WorkspaceRole | undefined);
  }

  private async fetchUsers() {
    if (this.status === 'fetching') {
      return [];
    }

    this.status = 'fetching';

    try {
      const position = await this.readPosition('users', this.user.workspaceId);
      const users = await database
        .selectFrom('users')
        .selectAll()
        .where('workspace_id', '=', this.user.workspaceId)
        .where('revision', '>', this.cursor)
        .where('revision', '<=', position)
        .orderBy('revision', 'asc')
        .limit(100)
        .execute();

      return users;
    } catch (error) {
      logger.error(
        {
          err: error,
          userId: this.user.userId,
          workspaceId: this.user.workspaceId,
          inputType: this.input.type,
          ...('rootId' in this.input ? { rootId: this.input.rootId } : {}),
        },
        'Error fetching users for sync'
      );
    } finally {
      this.status = 'pending';
    }

    return [];
  }

  private buildMessage(
    unsyncedUsers: SelectUser[],
    showEmailAddresses: boolean
  ): SynchronizerOutputMessage<SyncUsersInput> {
    const items: SyncUserData[] = unsyncedUsers.map((user) => ({
      id: user.id,
      workspaceId: user.workspace_id,
      email: user.email,
      role: user.role,
      name: user.name,
      avatar: user.avatar,
      customName: user.custom_name,
      customAvatar: user.custom_avatar,
      createdAt: user.created_at.toISOString(),
      updatedAt: user.updated_at?.toISOString() ?? null,
      revision: user.revision.toString(),
      status: user.status,
    }));

    return {
      type: 'synchronizer.output',
      userId: this.user.userId,
      id: this.id,
      items: items.map((item) => ({
        cursor: item.revision,
        data:
          showEmailAddresses || item.id === this.user.userId
            ? item
            : hideContactDetails(item),
      })),
    };
  }

  public acceptsEvent(event: Event) {
    if (
      event.type === 'user.created' &&
      event.workspaceId === this.user.workspaceId
    ) {
      return true;
    }

    if (
      event.type === 'user.updated' &&
      event.workspaceId === this.user.workspaceId
    ) {
      return true;
    }

    return false;
  }
}
