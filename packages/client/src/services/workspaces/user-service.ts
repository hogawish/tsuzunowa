import AsyncLock from 'async-lock';
import { sql } from 'kysely';

import { SelectUser } from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapUser } from '@colanode/client/lib/mappers';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  canSeeEmailAddresses,
  createDebugger,
  hideContactDetails,
  SyncUserData,
  UserOutput,
} from '@colanode/core';

const debug = createDebugger('desktop:service:user');

export class UserService {
  private readonly workspace: WorkspaceService;
  // Hiding what is stored must not pass a row that is being written.
  private readonly writes = new AsyncLock();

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

  /** Whether the email addresses of other people stay out of this device. */
  public get hidesContactDetails(): boolean {
    return !canSeeEmailAddresses(this.workspace.role);
  }

  /** Whether addresses are missing here that a member is meant to have. */
  public async lacksContactDetails(): Promise<boolean> {
    const row = await this.workspace.database
      .selectFrom('users')
      .select('id')
      .where('email', '=', '')
      .where('id', '!=', this.workspace.userId)
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }

  /**
   * Takes the addresses out that arrived while this person could see them, or
   * from a server that still sent them to everybody.
   */
  public async removeContactDetails(): Promise<void> {
    await this.writes.acquire('users', async () => {
      const { database, userId } = this.workspace;
      const rows = await database
        .selectFrom('users')
        .select(['id', 'email', 'name', 'custom_name as customName'])
        .where('id', '!=', userId)
        .execute();
      const changes = rows.flatMap((row) => {
        const hidden = hideContactDetails(row);
        return hidden.email !== row.email ||
          hidden.name !== row.name ||
          hidden.customName !== row.customName
          ? [hidden]
          : [];
      });
      if (changes.length === 0) return;

      // Without this the old text stays readable in the file.
      await sql`pragma secure_delete = on`.execute(database);
      for (const { id, email, name, customName } of changes) {
        const updatedUser = await database
          .updateTable('users')
          .returningAll()
          .set({ email, name, custom_name: customName })
          .where('id', '=', id)
          .executeTakeFirst();
        if (updatedUser) this.publish('user.updated', updatedUser);
      }
      try {
        // Copies that SQLite left behind while it moved rows around.
        await sql`vacuum`.execute(database);
        await sql`pragma wal_checkpoint(truncate)`.execute(database);
      } catch (error) {
        debug(`Could not compact the workspace database: ${error}`);
      }
    });
  }

  private async save(user: UserOutput | SyncUserData) {
    await this.writes.acquire('users', () =>
      this.write(
        this.hidesContactDetails && user.id !== this.workspace.userId
          ? hideContactDetails(user)
          : user
      )
    );
  }

  private async write(user: UserOutput | SyncUserData) {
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
        email: user.email,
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
      .where((eb) =>
        eb.or([
          eb('revision', '<', user.revision),
          // The same version of a person, now with the address that was
          // withheld before.
          ...(user.email
            ? [
                eb.and([
                  eb('revision', '=', user.revision),
                  eb('email', '=', ''),
                ]),
              ]
            : []),
        ])
      )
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
