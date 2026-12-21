import { eventBus } from '@colanode/client/lib/event-bus';
import { mapAccount, mapWorkspace } from '@colanode/client/lib/mappers';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import {
  AccountService,
  SessionApplyError,
} from '@colanode/client/services/accounts/account-service';
import { AppService } from '@colanode/client/services/app-service';
import { ServerService } from '@colanode/client/services/server-service';
import { LoginSuccessOutput } from '@colanode/core';

export abstract class AuthMutationHandlerBase {
  protected readonly app: AppService;

  constructor(app: AppService) {
    this.app = app;
  }

  /**
   * Records the session each account on this server is on, before the request
   * goes out. A sign-in that takes longer than another one started after it
   * must not overwrite the newer session, and the account id is only known
   * once the response arrives, so every candidate is captured up front.
   */
  protected captureSessions(server: ServerService): Map<string, number> {
    const generations = new Map<string, number>();
    for (const account of this.app.getAccounts()) {
      if (account.server.domain === server.domain) {
        generations.set(account.id, account.sessionGeneration);
      }
    }
    return generations;
  }

  protected async handleLoginSuccess(
    login: LoginSuccessOutput,
    server: ServerService,
    generations?: Map<string, number>
  ): Promise<void> {
    try {
      await this.persistLogin(login, server, generations);
    } catch (error) {
      throw this.toLoginError(error);
    }
  }

  /**
   * Signs back in on an account whose session was invalidated.
   */
  protected async handleRestoreSession(
    account: AccountService,
    login: LoginSuccessOutput,
    generations?: Map<string, number>
  ): Promise<void> {
    try {
      await account.restoreSession(login, generations?.get(account.id));
    } catch (error) {
      throw this.toLoginError(error);
    }
  }

  private toLoginError(error: unknown): MutationError {
    if (error instanceof MutationError) {
      return error;
    }

    if (error instanceof SessionApplyError) {
      return new MutationError(
        MutationErrorCode.AccountLoginFailed,
        error.message
      );
    }

    // The server accepted the sign-in and only this device failed to keep it.
    // Saying which half failed keeps a local fault from reading as a server
    // fault, without putting the internal error on screen.
    return new MutationError(
      MutationErrorCode.AccountLoginFailed,
      'Signed in, but this device could not save the session. Please try again.'
    );
  }

  private async persistLogin(
    login: LoginSuccessOutput,
    server: ServerService,
    generations?: Map<string, number>
  ): Promise<void> {
    const expectedGeneration = generations?.get(login.account.id);
    const existing = this.app.getAccount(login.account.id);
    if (existing) {
      if (existing.server.domain !== server.domain) {
        throw new MutationError(
          MutationErrorCode.AccountLoginFailed,
          'This account is already signed in on another server. Sign out of it first.'
        );
      }

      // Reached whether or not the session still has a token. Creating the
      // account again would break on its primary key and surface as an
      // unexplained failure.
      await existing.replaceSession(login, expectedGeneration);
      return;
    }

    // The row can outlive its service: an earlier sign-in saves the account
    // and then fails to initialize it. Inserting again would break on the
    // primary key, so the service is rebuilt from the row that is there.
    const stored = await this.app.database
      .selectFrom('accounts')
      .selectAll()
      .where('id', '=', login.account.id)
      .executeTakeFirst();

    if (stored) {
      if (stored.server !== server.domain) {
        throw new MutationError(
          MutationErrorCode.AccountLoginFailed,
          'This account is already signed in on another server. Sign out of it first.'
        );
      }

      const rebuilt = await this.app.initAccount(mapAccount(stored));
      await rebuilt.replaceSession(login, expectedGeneration);
      return;
    }

    const { createdAccount, createdWorkspaces } = await this.app.database
      .transaction()
      .execute(async (trx) => {
        const createdAccount = await trx
          .insertInto('accounts')
          .returningAll()
          .values({
            id: login.account.id,
            email: login.account.email,
            name: login.account.name,
            server: server.domain,
            token: login.token,
            device_id: login.deviceId,
            avatar: login.account.avatar,
            created_at: new Date().toISOString(),
          })
          .executeTakeFirst();

        if (!createdAccount) {
          throw new MutationError(
            MutationErrorCode.AccountLoginFailed,
            'Account login failed, please try again.'
          );
        }

        const createdWorkspaces = [];
        if (login.workspaces.length > 0) {
          for (const workspace of login.workspaces) {
            const createdWorkspace = await trx
              .insertInto('workspaces')
              .returningAll()
              .values({
                workspace_id: workspace.id,
                name: workspace.name,
                user_id: workspace.user.id,
                account_id: createdAccount.id,
                role: workspace.user.role,
                max_file_size: workspace.maxFileSize ?? undefined,
                avatar: workspace.avatar,
                description: workspace.description,
                created_at: new Date().toISOString(),
                status: workspace.status,
              })
              .executeTakeFirst();

            if (createdWorkspace) {
              createdWorkspaces.push(createdWorkspace);
            }
          }
        }

        return { createdAccount, createdWorkspaces };
      });

    const account = mapAccount(createdAccount);
    await this.app.initAccount(account);

    eventBus.publish({
      type: 'account.created',
      account: account,
    });

    for (const createdWorkspace of createdWorkspaces) {
      await this.app.initWorkspace(createdWorkspace);
      eventBus.publish({
        type: 'workspace.created',
        workspace: mapWorkspace(createdWorkspace),
      });
    }
  }
}
