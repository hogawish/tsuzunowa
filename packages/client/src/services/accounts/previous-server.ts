import { SelectAccount } from '@colanode/client/databases/app';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapAccount } from '@colanode/client/lib/mappers';
import { unnamedPreviousServer } from '@colanode/client/lib/server-instance';
import { removeAccountFromDevice } from '@colanode/client/services/accounts/account-removal';
import { AppService } from '@colanode/client/services/app-service';
import { Account } from '@colanode/client/types/accounts';
import { createDebugger } from '@colanode/core';

const debug = createDebugger('desktop:service:previous-server');

/**
 * Removes what an earlier server at the same address left on this device, once
 * the one that is there now has let somebody in. Whatever exists only on this
 * device stays, until the person removes it.
 */
export const clearPreviousServerAccounts = async (
  app: AppService,
  current: Account,
  instanceId: string
): Promise<void> => {
  const rows = await app.database
    .selectFrom('accounts')
    .selectAll()
    .where('server', '=', current.server)
    .where('id', '!=', current.id)
    .where('token', '=', '')
    .execute();

  for (const row of rows) {
    if (!isFromPreviousServer(row, current, instanceId)) continue;
    try {
      if (await holdsUnsentWork(app, row.id)) {
        if (!row.server_instance) await markPrevious(app, row.id);
      } else {
        await removeAccountFromDevice(app, row.id, true);
      }
    } catch (error) {
      debug('Could not clear an account of an earlier server', error);
    }
  }
};

const isFromPreviousServer = (
  row: SelectAccount,
  current: Account,
  instanceId: string
): boolean =>
  row.server_instance
    ? row.server_instance !== instanceId
    : // One server has one account for an address. Another one that is signed
      // out can just as well be a second account on this server.
      row.email.toLowerCase() === current.email.toLowerCase();

/** Also true if that could not be found out. */
const holdsUnsentWork = async (
  app: AppService,
  accountId: string
): Promise<boolean> => {
  const unsent = await app.mediator.executeQuery({
    type: 'account.unsent.changes',
    accountId,
  });
  if (!unsent || unsent.edits || unsent.files || unsent.values) return true;

  for (const workspace of app.getWorkspaces()) {
    if (workspace.accountId !== accountId) continue;
    // What a server refused, kept for the person to copy.
    const undone = await workspace.database
      .selectFrom('undone_changes')
      .select('id')
      .limit(1)
      .executeTakeFirst();
    if (undone) return true;
  }
  return false;
};

const markPrevious = async (app: AppService, accountId: string) => {
  const row = await app.database
    .updateTable('accounts')
    .set({ server_instance: unnamedPreviousServer })
    .where('id', '=', accountId)
    .where('token', '=', '')
    .returningAll()
    .executeTakeFirst();
  if (!row) return;
  const account = mapAccount(row);
  app.getAccount(accountId)?.updateAccount(account);
  eventBus.publish({ type: 'account.updated', account });
};
