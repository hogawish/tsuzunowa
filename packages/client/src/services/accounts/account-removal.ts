import { eventBus } from '@colanode/client/lib/event-bus';
import {
  mapAccount,
  mapMetadata,
  mapWorkspace,
} from '@colanode/client/lib/mappers';
import { AppService } from '@colanode/client/services/app-service';

/**
 * Removes everything this device holds for an account, including edits that
 * never reached the server. Works from the stored rows, so it also clears an
 * account or workspace that failed to open. Returns false if there was
 * nothing to remove, and throws if something could not be removed.
 */
export const removeAccountFromDevice = async (
  app: AppService,
  accountId: string
): Promise<boolean> => {
  const account = app.getAccount(accountId);
  // Reports success even when part of it failed; the rows below say what is left.
  await account?.logout();

  return app.accountSessions.run(accountId, async () => {
    // A sign-in that was already in flight must not bring the account back.
    app.accountSessions.advance(accountId);

    const workspaces = await app.database
      .selectFrom('workspaces')
      .selectAll()
      .where('account_id', '=', accountId)
      .execute();

    for (const workspace of workspaces) {
      const userId = workspace.user_id;
      await app.kysely.delete(app.path.workspaceDatabase(userId));
      await app.fs.delete(app.path.workspace(userId));
      await app.database
        .deleteFrom('workspaces')
        .where('user_id', '=', userId)
        .execute();
      await deleteMetadata(app, userId);
      eventBus.publish({
        type: 'workspace.deleted',
        workspace: mapWorkspace(workspace),
      });
    }

    const row = await app.database
      .deleteFrom('accounts')
      .returningAll()
      .where('id', '=', accountId)
      .executeTakeFirst();

    if (row) {
      await deleteMetadata(app, accountId);
      if (row.token) {
        await app.jobs.addJob({
          type: 'token.delete',
          token: row.token,
          server: row.server,
        });
      }
      await app.jobs.removeJobSchedule(`account.sync.${accountId}`);
      app.getAccount(accountId)?.dispose();
      eventBus.publish({ type: 'account.deleted', account: mapAccount(row) });
    }

    return !!(account || row || workspaces.length > 0);
  });
};

const deleteMetadata = async (app: AppService, namespace: string) => {
  const deleted = await app.database
    .deleteFrom('metadata')
    .returningAll()
    .where('namespace', '=', namespace)
    .execute();

  for (const metadata of deleted) {
    eventBus.publish({
      type: 'metadata.deleted',
      metadata: mapMetadata(metadata),
    });
  }
};
