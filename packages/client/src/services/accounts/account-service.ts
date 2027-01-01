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
import { describeReauthenticationRefusal } from '@colanode/client/lib/reauthentication-refusal';
import { keepRetryTime, readRetryTime } from '@colanode/client/lib/retry-times';
import { syncMetrics } from '@colanode/client/lib/sync-metrics';
import { removeWorkspaceFromDevice } from '@colanode/client/services/accounts/account-removal';
import { AccountSocket } from '@colanode/client/services/accounts/account-socket';
import { clearPreviousServerAccounts } from '@colanode/client/services/accounts/previous-server';
import { AppService } from '@colanode/client/services/app-service';
import { ServerService } from '@colanode/client/services/server-service';
import { Account } from '@colanode/client/types/accounts';
import {
  AccountSyncOutput,
  ApiErrorCode,
  LoginSuccessOutput,
  createDebugger,
  Message,
  WorkspaceStatus,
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
        (event.type === 'server.availability.changed' &&
          event.isAvailable &&
          event.domain === this.server.domain) ||
        // A role that changed while this device was away was never announced.
        (event.type === 'account.connection.opened' &&
          event.accountId === this.account.id)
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

    this.socket.restoreWait(await readRetryTime(this.app.database, this.id));
    this.socket.checkConnection();
  }

  /** Remembers until when the server wants no new connection. */
  public async keepConnectionWait(until: number): Promise<void> {
    await this.app.accountSessions.run(this.id, async () => {
      // Nothing of a removed account stays behind.
      if (this.app.getAccount(this.id) !== this) return;
      await keepRetryTime(this.app.database, this.id, until);
    });
  }

  public updateAccount(account: Account): void {
    this.account.email = account.email;
    if (this.account.token !== account.token) {
      this.authenticatedClient = this.buildClient(account.token);
      this.account.token = account.token;
    }
    this.account.deviceId = account.deviceId;
    this.account.serverInstance = account.serverInstance;
  }

  public async requireReauthentication(
    token: string,
    revision = this.app.accountSessions.capture()
  ): Promise<void> {
    await this.app.accountSessions.run(this.id, async () => {
      if (
        !token ||
        token !== this.token ||
        this.app.getAccount(this.id) !== this ||
        !this.app.accountSessions.isCurrent(this.id, revision)
      )
        return;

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

      this.app.accountSessions.advance(this.id);
      const account = mapAccount(updated);
      this.updateAccount(account);
      this.socket.close();
      eventBus.publish({
        type: 'account.connection.closed',
        accountId: this.id,
      });
      eventBus.publish({ type: 'account.updated', account });
      // The session can have ended because the ways to sign in changed, or
      // because another server answers now. Show what is right for that.
      this.app.jobs.triggerJobSchedule(this.server.syncScheduleId);
    });
  }

  /**
   * Signs back in after the session was invalidated. The signed-out state is
   * required here, so a stale response cannot replace a live session.
   */
  public async restoreSession(
    login: LoginSuccessOutput,
    revision: number
  ): Promise<void> {
    await this.applyLogin(login, revision, true);
  }

  /** Replaces an existing session while the caller holds its account lock. */
  public async replaceSession(
    login: LoginSuccessOutput,
    revision: number
  ): Promise<void> {
    await this.applyLogin(login, revision, false);
  }

  private async applyLogin(
    login: LoginSuccessOutput,
    revision: number,
    requireSignedOut: boolean
  ): Promise<void> {
    const refusal =
      login.account.id !== this.id
        ? 'account-id-mismatch'
        : requireSignedOut && this.token
          ? 'already-signed-in'
          : null;
    if (refusal) {
      throw new SessionApplyError(
        describeReauthenticationRefusal(refusal, {
          savedAccountId: this.id,
          serverAccountId: login.account.id,
        })
      );
    }

    const applied = await this.applySnapshot(login, this.token, revision, {
      token: login.token,
      deviceId: login.deviceId,
    });

    if (!applied) {
      throw new SessionApplyError(
        'Another sign-in finished first. Please try again.'
      );
    }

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

  public async logout(
    expectedToken?: string,
    revision?: number
  ): Promise<void> {
    const resume = this.socket.pause();
    await this.app.accountSessions
      .run(this.id, async () => {
        if (
          this.app.getAccount(this.id) !== this ||
          (expectedToken !== undefined && this.token !== expectedToken) ||
          (revision !== undefined &&
            !this.app.accountSessions.isCurrent(this.id, revision))
        )
          return;
        // Leave a revision behind even after removing the AccountService.
        this.app.accountSessions.advance(this.id);
        await this.deleteAccount();
      })
      .finally(resume);
  }

  public dispose(): void {
    this.socket.dispose();
    eventBus.unsubscribe(this.eventSubscriptionId);
  }

  private async deleteAccount(): Promise<void> {
    let removed = false;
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
      removed = true;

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
    } catch (error) {
      debug(`Error logging out of account ${this.account.id}: ${error}`);
    } finally {
      // Once the row is gone, retire its service even if ancillary cleanup
      // failed. A later explicit login must be able to create it again.
      if (removed) {
        this.dispose();
        eventBus.publish({ type: 'account.deleted', account: this.account });
      }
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
    if (
      !token ||
      !this.server.isAvailable ||
      this.app.getAccount(this.id) !== this
    )
      return;
    const revision = this.app.accountSessions.capture();

    try {
      const response = await this.client
        .post('v1/accounts/sync', syncMetrics?.httpOptions('accountSync'))
        .json<AccountSyncOutput>();
      await this.app.accountSessions.run(this.id, async () => {
        if (
          this.app.getAccount(this.id) !== this ||
          this.token !== token ||
          !this.app.accountSessions.isCurrent(this.id, revision)
        )
          return;
        if (await this.applySnapshot(response, token, revision))
          this.socket.checkConnection();
      });
      if (response.serverInstanceId && this.token === token)
        await clearPreviousServerAccounts(
          this.app,
          this.account,
          response.serverInstanceId
        );
    } catch (error) {
      if (
        this.token !== token ||
        !this.app.accountSessions.isCurrent(this.id, revision)
      )
        return;
      const { code } = await parseApiError(error);
      if (
        code === ApiErrorCode.SessionExpired ||
        code === ApiErrorCode.TokenInvalid ||
        code === ApiErrorCode.TokenMissing ||
        code === ApiErrorCode.DeviceNotFound
      ) {
        await this.requireReauthentication(token, revision);
      } else if (code === ApiErrorCode.AccountNotFound) {
        await this.logout(token, revision);
      } else {
        debug(`Failed to sync account ${this.account.email}: ${error}`);
      }
    }
  }

  /**
   * Returns false when the session changed while the write was in flight, so
   * callers do not treat a sign-in that lost the race as a success. The
   * revision is the one captured before the answer was requested.
   */
  private async applySnapshot(
    response: AccountSyncOutput,
    expectedToken: string,
    revision: number,
    session?: { token: string; deviceId: string }
  ): Promise<boolean> {
    const sessions = this.app.accountSessions;
    for (const workspace of response.workspaces)
      sessions.confirmWorkspace(workspace.user.id, revision);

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
            // A sign-in does not say which server it was. The next sync does.
            server_instance:
              response.serverInstanceId ?? (session ? null : undefined),
          })
          .where('id', '=', this.account.id)
          .where('token', '=', expectedToken)
          .executeTakeFirst();

        if (!updatedAccount) {
          return null;
        }

        const createdWorkspaces: SelectWorkspace[] = [];
        const updatedWorkspaces: SelectWorkspace[] = [];

        const currentWorkspaces = await trx
          .selectFrom('workspaces')
          .selectAll()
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
                kind: workspace.kind,
                status: workspace.status,
                page_roles: workspace.user.pageRoles
                  ? JSON.stringify(workspace.user.pageRoles)
                  : null,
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
                kind: workspace.kind,
                page_roles: workspace.user.pageRoles
                  ? JSON.stringify(workspace.user.pageRoles)
                  : null,
              })
              .executeTakeFirst();

            if (createdWorkspace) {
              createdWorkspaces.push(createdWorkspace);
            }
          }
        }

        // One that is still being moved in stays on the device that does it.
        // The answer to a sign-in does not name it, and the next sync does.
        const serverUserIds = new Set([
          ...response.workspaces.map((w) => w.user.id),
          ...(response.moving ?? []),
        ]);
        const deletedWorkspaces = currentWorkspaces.filter(
          (workspace) =>
            !serverUserIds.has(workspace.user_id) &&
            !(session && workspace.status === WorkspaceStatus.Moving) &&
            sessions.canRemoveWorkspace(workspace.user_id, revision)
        );

        return {
          updatedAccount,
          createdWorkspaces,
          updatedWorkspaces,
          deletedWorkspaces,
        };
      });

    if (!result || this.token !== expectedToken) return false;
    const account = mapAccount(result.updatedAccount);
    // This person is no longer in these workspaces, so their data leaves the
    // device too. What could not be removed is tried again on the next sync.
    for (const deletedWorkspace of result.deletedWorkspaces) {
      try {
        await removeWorkspaceFromDevice(this.app, deletedWorkspace);
      } catch (error) {
        debug('Workspace removal will retry on the next sync', error);
        eventBus.publish({
          type: 'workspace.deleted',
          workspace: mapWorkspace(deletedWorkspace),
        });
      }
    }

    const roleChanges = result.updatedWorkspaces.map((row) => {
      const workspace = mapWorkspace(row);
      return this.app
        .getWorkspace(workspace.userId)
        ?.updateWorkspace(workspace);
    });
    this.updateAccount(account);
    eventBus.publish({ type: 'account.updated', account });
    await Promise.all(roleChanges);

    const inviters = new Map(
      response.workspaces.map(({ user }) => [user.id, user.invitedBy])
    );
    for (const [type, rows] of [
      ['workspace.created', result.createdWorkspaces],
      ['workspace.updated', result.updatedWorkspaces],
    ] as const) {
      for (const row of rows) {
        try {
          await this.app.initWorkspace(row);
          const workspace = mapWorkspace(row);
          eventBus.publish(
            type === 'workspace.created'
              ? { type, workspace, invitedBy: inviters.get(workspace.userId) }
              : { type, workspace }
          );
        } catch (error) {
          debug('Workspace initialization will retry on the next sync', error);
        }
      }
    }

    return true;
  }
}
