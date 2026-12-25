import { SelectUser } from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapUser } from '@colanode/client/lib/mappers';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { createDebugger, SyncUserData, UserOutput } from '@colanode/core';

const debug = createDebugger('desktop:service:user');

export class UserService {
  private readonly workspace: WorkspaceService;

  constructor(workspaceService: WorkspaceService) {
    this.workspace = workspaceService;
  }

  public async upsert(user: UserOutput) {
    debug(
      `Upserting user ${user.id} in workspace ${this.workspace.workspaceId}`
    );

    await this.save(user);
  }

  public async syncServerUser(user: SyncUserData) {
    debug(
      `Syncing server user ${user.id} in workspace ${this.workspace.workspaceId}`
    );

    await this.save(user);
  }

  private async save(user: UserOutput | SyncUserData) {
    // Two statements, because the row an upsert returns does not say whether
    // it was there before, and the lists on screen have to know.
    const createdUser = await this.workspace.database
      .insertInto('users')
      .returningAll()
      .values({
        id: user.id,
        email: user.email,
        name: user.name,
        avatar: user.avatar,
        role: user.role,
        revision: user.revision,
        created_at: user.createdAt,
        updated_at: user.updatedAt,
        status: user.status,
        custom_name: user.customName,
        custom_avatar: user.customAvatar,
      })
      .onConflict((oc) => oc.columns(['id']).doNothing())
      .executeTakeFirst();

    if (createdUser) {
      this.publish('user.created', createdUser);
      return;
    }

    const updatedUser = await this.workspace.database
      .updateTable('users')
      .returningAll()
      .set({
        name: user.name,
        avatar: user.avatar,
        custom_name: user.customName,
        custom_avatar: user.customAvatar,
        role: user.role,
        status: user.status,
        revision: user.revision,
        updated_at: user.updatedAt,
      })
      .where('id', '=', user.id)
      .where('revision', '<', user.revision)
      .executeTakeFirst();

    if (updatedUser) {
      this.publish('user.updated', updatedUser);
    }
  }

  private publish(type: 'user.created' | 'user.updated', user: SelectUser) {
    eventBus.publish({
      type,
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      user: mapUser(user),
    });
  }
}
