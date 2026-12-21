import { KyInstance } from 'ky';
import ms from 'ms';

import { SelectWorkspace } from '@colanode/client/databases';
import { eventBus } from '@colanode/client/lib/event-bus';
import { parseApiError } from '@colanode/client/lib/ky';
import {
  mapAccount,
  mapMetadata,
  mapWorkspace,
} from '@colanode/client/lib/mappers';
import { syncMetrics } from '@colanode/client/lib/sync-metrics';
import { AccountSocket } from '@colanode/client/services/accounts/account-socket';
import { AppService } from '@colanode/client/services/app-service';
import { ServerService } from '@colanode/client/services/server-service';
import { Account } from '@colanode/client/types/accounts';
import {
  AccountSyncOutput,
  ApiErrorCode,
  LoginSuccessOutput,
  createDebugger,
  Message,
} from '@colanode/core';

const debug = createDebugger('desktop:service:account');

// Raised when a sign-in cannot be applied to this device. The message is
// meant for the person signing in, so callers may surface it as it is.
export class SessionApplyError extends Error {}

export class AccountService {
  public readonly account: Account;
  public readonly socket: AccountSocket;
  private authenticatedClient: KyInstance;
  public readonly app: AppService;
  public readonly server: ServerService;

  // Counts the sessions this account has had on this device. A sign-in
  // captures it before its request and checks it again before applying,
  // so a slow response cannot overwrite a session that started later.
  private sessionGenerationValue = 0;

  private readonly accountSyncJobScheduleId: string;
  private readonly eventSubscriptionId: string;

  constructor(account: Account, server: ServerService, app: AppService) {
    debug(`Initializing account service for account ${account.id}`);

    this.account = account;
    this.server = server;
    this.app = app;

    this.socket = new AccountSocket(this);
    this.authenticatedClient = this.buildClient(account.token);

    this.accountSyncJobScheduleId = `account.sync.${this.account.id}`;
    this.eventSubscriptionId = eventBus.subscribe((event) => {
      if (
        event.type === 'account.connection.message.received' &&
        event.accountId === this.account.id
      ) {
        this.handleMessage(event.message);
      } else if (
        event.type === 'server.availability.changed' &&
        event.isAvailable &&
        event.domain === this.server.domain
      ) {
        this.app.jobs.triggerJobSchedule(this.accountSyncJobScheduleId);
      }
    });
  }

  public get id(): string {
    return this.account.id;
  }

  public get token(): string {
    return this.account.token;
  }

  public get client(): KyInstance {
    return this.authenticatedClient;
  }

  private buildClient(token: string): KyInstance {
    return this.app.client.extend({
      prefixUrl: this.server.httpBaseUrl,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  }

  public get sessionGeneration(): number {
    return this.sessionGenerationValue;
  }

  public get deviceId(): string {
    return this.account.deviceId;
  }

  public async init(): Promise<void> {
    await this.app.jobs.upsertJobSchedule(
      this.accountSyncJobScheduleId,
      {
        type: 'account.sync',
        accountId: this.account.id,
      },
      ms('1 minute'),
      {
        deduplication: {
          key: this.accountSyncJobScheduleId,
          replace: true,
        },
      }
    );

    this.socket.checkConnection();
  }

  public updateAccount(account: Account): void {
    this.account.email = account.email;
    if (this.account.token !== account.token) {
      this.authenticatedClient = this.buildClient(account.token);
      this.account.token = account.token;
    }
    this.account.deviceId = account.deviceId;
  }

  public async requireReauthentication(token: string): Promise<void> {
    if (!token || token !== this.token) return;

    // The empty token records a signed-out session without deleting its
    // workspace databases or queued edits. It survives an app restart.
    const updated = await this.app.database
      .updateTable('accounts')
      .where('id', '=', this.id)
      .where('token', '=', token)
      .set({ token: '' })
      .returningAll()
      .executeTakeFirst();
    if (!updated || token !== this.token) return;

    this.sessionGenerationValue += 1;
    const account = mapAccount(updated);
    this.updateAccount(account);
    this.socket.close();
    eventBus.publish({ type: 'account.connection.closed', accountId: this.id });
    eventBus.publish({ type: 'account.updated', account });
  }

  /**
   * Signs back in after the session was invalidated. The signed-out state is
   * required here, so a stale response cannot replace a live session.
   */
  public async restoreSession(
    login: LoginSuccessOutput,
    expectedGeneration?: number
  ): Promise<void> {
    await this.applyLogin(login, {
      requireSignedOut: true,
      expectedGeneration,
    });
  }

  /**
   * Signs in again on an account this device already holds, whether or not it
   * still has a token. Without this a repeat sign-in would try to create the
   * account a second time and break on the primary key.
   */
  public async replaceSession(
    login: LoginSuccessOutput,
    expectedGeneration?: number
  ): Promise<void> {
    await this.applyLogin(login, {
      requireSignedOut: false,
      expectedGeneration,
    });
  }

  private async applyLogin(
    login: LoginSuccessOutput,
    options: { requireSignedOut: boolean; expectedGeneration?: number }
  ): Promise<void> {
    if (login.account.id !== this.id) {
      throw new SessionApplyError('Sign in with the original account.');
    }

    if (options.requireSignedOut && this.token) {
      throw new SessionApplyError('Sign in with the original account.');
    }

    if (
      options.expectedGeneration !== undefined &&
      options.expectedGeneration !== this.sessionGenerationValue
    ) {
      throw new SessionApplyError(
        'Another sign-in finished first. Please try again.'
      );
    }

    // Fixed here, from the value the checks above read, so the write detects
    // anything that changes the session between now and the update.
    const expectedToken = this.token;
    const applied = await this.applySnapshot(login, expectedToken, {
      token: login.token,
      deviceId: login.deviceId,
    });

    if (!applied) {
      throw new SessionApplyError(
        'Another sign-in finished first. Please try again.'
      );
    }

    this.sessionGenerationValue += 1;
    this.socket.reconnect();
    const authorizedUsers = new Set(
      login.workspaces.map((workspace) => workspace.user.id)
    );
    for (const workspace of this.app.getWorkspaces()) {
      if (
        workspace.accountId === this.id &&
        authorizedUsers.has(workspace.userId)
      ) {
        await workspace.mutations
          .schedulePending()
          .catch((error) =>
            debug('Could not schedule queued edits after signing in', error)
          );
      }
    }
  }

  public async logout(): Promise<void> {
    try {
      const workspaces = this.app
        .getWorkspaces()
        .filter((w) => w.account.id === this.account.id);

      for (const workspace of workspaces) {
        await workspace.delete();
      }

      const deletedAccount = await this.app.database
        .deleteFrom('accounts')
        .where('id', '=', this.account.id)
        .executeTakeFirst();

      if (!deletedAccount) {
        throw new Error('Failed to delete account');
      }

      this.sessionGenerationValue += 1;

      const deletedMetadata = await this.app.database
        .deleteFrom('metadata')
        .returningAll()
        .where('namespace', '=', this.account.id)
        .execute();

      if (deletedMetadata.length > 0) {
        for (const metadata of deletedMetadata) {
          eventBus.publish({
            type: 'metadata.deleted',
            metadata: mapMetadata(metadata),
          });
        }
      }

      if (this.token) {
        await this.app.jobs.addJob(
          {
            type: 'token.delete',
            token: this.token,
            server: this.server.domain,
          },
          {
            retries: 10,
            delay: ms('1 second'),
          }
        );
      }

      await this.app.jobs.removeJobSchedule(this.accountSyncJobScheduleId);

      this.socket.close();
      eventBus.unsubscribe(this.eventSubscriptionId);

      eventBus.publish({
        type: 'account.deleted',
        account: this.account,
      });
    } catch (error) {
      debug(`Error logging out of account ${this.account.id}: ${error}`);
    }
  }

  private handleMessage(message: Message): void {
    if (
      message.type === 'account.updated' ||
      message.type === 'workspace.deleted' ||
      message.type === 'workspace.updated' ||
      message.type === 'user.created' ||
      message.type === 'user.updated'
    ) {
      this.app.jobs.triggerJobSchedule(this.accountSyncJobScheduleId);
    }
  }

  public async sync(): Promise<void> {
    const token = this.token;
    if (!token || !this.server.isAvailable) return;

    try {
      const response = await this.client
        .post('v1/accounts/sync', syncMetrics?.httpOptions('accountSync'))
        .json<AccountSyncOutput>();
      if (this.token !== token) return;
      await this.applySnapshot(response, token);
      this.socket.checkConnection();
    } catch (error) {
      if (this.token !== token) return;
      const { code } = await parseApiError(error);
      if (
        code === ApiErrorCode.SessionExpired ||
        code === ApiErrorCode.TokenInvalid ||
        code === ApiErrorCode.TokenMissing ||
        code === ApiErrorCode.DeviceNotFound
      ) {
        await this.requireReauthentication(token);
      } else if (code === ApiErrorCode.AccountNotFound) {
        if (this.token === token) await this.logout();
      } else {
        debug(`Failed to sync account ${this.account.email}: ${error}`);
      }
    }
  }

  /**
   * Returns false when the session changed while the write was in flight, so
   * callers do not treat a sign-in that lost the race as a success.
   */
  private async applySnapshot(
    response: AccountSyncOutput,
    expectedToken: string,
    session?: { token: string; deviceId: string }
  ): Promise<boolean> {
    const hasChanges =
      response.account.name !== this.account.name ||
      response.account.avatar !== this.account.avatar;

    // Execute all database operations in a single transaction
    const result = await this.app.database
      .transaction()
      .execute(async (trx) => {
        // Update account
        const updatedAccount = await trx
          .updateTable('accounts')
          .returningAll()
          .set({
            name: response.account.name,
            avatar: response.account.avatar,
            ...(session && {
              token: session.token,
              device_id: session.deviceId,
            }),
            updated_at: hasChanges
              ? new Date().toISOString()
              : this.account.updatedAt,
            synced_at: new Date().toISOString(),
          })
          .where('id', '=', this.account.id)
          .where('token', '=', expectedToken)
          .executeTakeFirst();

        if (!updatedAccount) {
          throw new Error('The local session changed. Please try again.');
        }

        const createdWorkspaces: SelectWorkspace[] = [];
        const updatedWorkspaces: SelectWorkspace[] = [];
        const deletedWorkspaces: SelectWorkspace[] = [];

        const currentWorkspaces = await trx
          .selectFrom('workspaces')
          .select('user_id')
          .where('account_id', '=', this.account.id)
          .execute();

        const currentUserIds = new Set(currentWorkspaces.map((w) => w.user_id));

        for (const workspace of response.workspaces) {
          if (currentUserIds.has(workspace.user.id)) {
            // Update existing workspace
            const updatedWorkspace = await trx
              .updateTable('workspaces')
              .returningAll()
              .set({
                name: workspace.name,
                description: workspace.description,
                avatar: workspace.avatar,
                role: workspace.user.role,
              })
              .where('user_id', '=', workspace.user.id)
              .where('account_id', '=', this.account.id)
              .executeTakeFirst();

            if (updatedWorkspace) {
              updatedWorkspaces.push(updatedWorkspace);
            }
          } else {
            // Create new workspace
            const createdWorkspace = await trx
              .insertInto('workspaces')
              .returningAll()
              .values({
                workspace_id: workspace.id,
                account_id: this.account.id,
                user_id: workspace.user.id,
                name: workspace.name,
                description: workspace.description,
                avatar: workspace.avatar,
                role: workspace.user.role,
                max_file_size: workspace.maxFileSize ?? undefined,
                created_at: new Date().toISOString(),
                status: workspace.status,
              })
              .executeTakeFirst();

            if (createdWorkspace) {
              createdWorkspaces.push(createdWorkspace);
            }
          }
        }

        const serverUserIds = new Set(
          response.workspaces.map((w) => w.user.id)
        );
        const usersToDelete = currentWorkspaces
          .filter((workspace) => !serverUserIds.has(workspace.user_id))
          .map((workspace) => workspace.user_id);

        if (usersToDelete.length > 0) {
          const deleted = await trx
            .deleteFrom('workspaces')
            .returningAll()
            .where('user_id', 'in', usersToDelete)
            .where('account_id', '=', this.account.id)
            .execute();

          for (const deletedWorkspace of deleted) {
            deletedWorkspaces.push(deletedWorkspace);
          }
        }

        return {
          updatedAccount,
          createdWorkspaces,
          updatedWorkspaces,
          deletedWorkspaces,
        };
      });

    if (this.token !== expectedToken) return false;
    const account = mapAccount(result.updatedAccount);
    for (const deletedWorkspace of result.deletedWorkspaces) {
      eventBus.publish({
        type: 'workspace.deleted',
        workspace: mapWorkspace(deletedWorkspace),
      });
    }

    for (const row of result.updatedWorkspaces) {
      const workspace = mapWorkspace(row);
      this.app.getWorkspace(workspace.userId)?.updateWorkspace(workspace);
    }
    this.updateAccount(account);
    eventBus.publish({ type: 'account.updated', account });

    for (const [type, rows] of [
      ['workspace.created', result.createdWorkspaces],
      ['workspace.updated', result.updatedWorkspaces],
    ] as const) {
      for (const row of rows) {
        try {
          await this.app.initWorkspace(row);
          eventBus.publish({ type, workspace: mapWorkspace(row) });
        } catch (error) {
          debug('Workspace initialization will retry on the next sync', error);
        }
      }
    }

    return true;
  }
}
