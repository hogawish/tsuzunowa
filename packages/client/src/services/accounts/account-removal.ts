import ms from 'ms';

import { SelectWorkspace } from '@colanode/client/databases/app';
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
  accountId: string,
  requireSignedOut = false
): Promise<boolean> => {
  // From here on, as the account goes last. It is only undone if it stays.
  const resume = app.getAccount(accountId)?.socket.pause();
  const removal = app.accountSessions.run(accountId, async () => {
    const account = app.getAccount(accountId);
    if (requireSignedOut) {
      const current = await app.database
        .selectFrom('accounts')
        .select('token')
        .where('id', '=', accountId)
        .executeTakeFirst();
      if (account?.token || current?.token)
        throw new Error(
          'This account signed in again. Review the device data before removing it.'
        );
    }
    // This revision and the complete deletion share the login/session lock.
    app.accountSessions.advance(accountId);

    const workspaces = await app.database
      .selectFrom('workspaces')
      .selectAll()
      .where('account_id', '=', accountId)
      .execute();

    for (const workspace of workspaces) {
      await removeWorkspaceFromDevice(app, workspace);
    }

    const row = await app.database
      .selectFrom('accounts')
      .selectAll()
      .where('id', '=', accountId)
      .executeTakeFirst();

    if (row) {
      if (row.token) {
        await app.jobs.addJob(
          {
            type: 'token.delete',
            token: row.token,
            server: row.server,
          },
          {
            retries: 10,
            delay: ms('1 second'),
          }
        );
      }
      await app.jobs.removeJobSchedule(`account.sync.${accountId}`);
      await deleteMetadata(app, accountId);
      await app.database
        .deleteFrom('accounts')
        .where('id', '=', accountId)
        .execute();
      account?.dispose();
      eventBus.publish({ type: 'account.deleted', account: mapAccount(row) });
    }

    return !!(account || row || workspaces.length > 0);
  });
  return removal.finally(resume);
};

/**
 * Closes a workspace and removes everything this device holds for it. The
 * stored row goes last, so a removal that throws can be tried again.
 */
export const removeWorkspaceFromDevice = async (
  app: AppService,
  workspace: SelectWorkspace
): Promise<void> => {
  const userId = workspace.user_id;
  const open = app.getWorkspace(userId);
  if (open) {
    await open.delete(true);
    return;
  }
  await app.kysely.delete(app.path.workspaceDatabase(userId));
  await app.fs.delete(app.path.workspace(userId));
  await app.jobs.removeJobSchedule(
    `workspace.files.clean.${workspace.account_id}.${workspace.workspace_id}`
  );
  await deleteMetadata(app, userId);
  await app.database
    .deleteFrom('workspaces')
    .where('user_id', '=', userId)
    .execute();
  eventBus.publish({
    type: 'workspace.deleted',
    workspace: mapWorkspace(workspace),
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
