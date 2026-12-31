import { randomUUID } from 'node:crypto';

import type { Selectable, Transaction } from 'kysely';

import {
  AccountStatus,
  type AdministeredWorkspaceRequest,
  type WorkspaceRequest,
  type WorkspaceRequestInput,
  type WorkspaceRequestPage,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { config } from '@colanode/server/lib/config';
import { canCreateWorkspace } from '@colanode/server/lib/creation-policy';
import { isServerOperator } from '@colanode/server/lib/server-operators';
import { cleanDeletedWorkspace } from '@colanode/server/lib/workspace-deletion';
import { createWorkspace } from '@colanode/server/lib/workspaces';

type Row = Selectable<DatabaseSchema['workspace_requests']>;
type Tx = Transaction<DatabaseSchema>;

const pageSize = 25;
const ownShown = 20;
const openLimit = 10;
const daysToUse = 30;

/** What is written while it waits may still be moved, up to this much more. */
const growth = { share: 1.2, items: 200, bytes: 100 * 1024 * 1024 };

export const areWorkspaceRequestsEnabled = () =>
  config.workspace.creation === 'managed';

/** Whether this account has to ask for a new, empty workspace. */
export const canRequestWorkspace = async (accountId: string) =>
  areWorkspaceRequestsEnabled() && !(await canCreateWorkspace(accountId));

const isExpired = (row: Row) =>
  row.state === 'approved' &&
  row.expires_at !== null &&
  row.expires_at.getTime() <= Date.now();

const toOutput = (row: Row): WorkspaceRequest => ({
  id: row.id,
  name: row.name,
  purpose: row.purpose,
  contents:
    row.source_id === null
      ? null
      : {
          sourceId: row.source_id,
          items: Number(row.item_count),
          files: Number(row.file_count),
          bytes: Number(row.file_bytes),
        },
  allowed:
    row.allowed_items === null || row.allowed_bytes === null
      ? null
      : { items: Number(row.allowed_items), bytes: Number(row.allowed_bytes) },
  state: isExpired(row) ? 'expired' : row.state,
  reason: row.reason,
  createdAt: row.created_at.toISOString(),
  decidedAt: row.decided_at?.toISOString() ?? null,
  endedAt: row.ended_at?.toISOString() ?? null,
  expiresAt: row.expires_at?.toISOString() ?? null,
  workspaceId: row.workspace_id,
});

export const listOwnWorkspaceRequests = async (accountId: string) => {
  const rows = await database
    .selectFrom('workspace_requests')
    .selectAll()
    .where('account_id', '=', accountId)
    .orderBy('sequence', 'desc')
    .limit(ownShown)
    .execute();
  return rows.map(toOutput);
};

export type WorkspaceRequestRefusal =
  | 'disabled'
  | 'denied'
  | 'not-needed'
  | 'already-open'
  | 'too-many'
  | 'missing'
  | 'changed'
  | 'inactive';

const lockAccount = async (tx: Tx, accountId: string) => {
  const account = await tx
    .selectFrom('accounts')
    .selectAll()
    .where('id', '=', accountId)
    .forUpdate()
    .executeTakeFirst();
  return account?.status === AccountStatus.Active ? account : null;
};

export const askForWorkspace = (
  accountId: string,
  { name, purpose, contents }: WorkspaceRequestInput
): Promise<WorkspaceRequest | WorkspaceRequestRefusal> =>
  database.transaction().execute(async (tx) => {
    if (!areWorkspaceRequestsEnabled()) return 'disabled';
    // Two requests of one person are looked at one after the other.
    if (!(await lockAccount(tx, accountId))) return 'inactive';
    // Moving in a workspace is approved also for those who may create one.
    // Only the ones who approve have nobody to ask.
    const isFree = contents
      ? await isServerOperator(accountId, tx)
      : await canCreateWorkspace(accountId, tx);
    if (isFree) return 'not-needed';

    const sourceId = contents?.sourceId ?? null;
    const open = await tx
      .selectFrom('workspace_requests')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('state', 'in', ['waiting', 'approved', 'moving'])
      .forUpdate()
      .execute();
    const now = new Date();
    const same = open.find((row) => row.source_id === sourceId);
    if (same && same.state !== 'approved') return 'already-open';
    if (!same && open.length >= openLimit) return 'too-many';
    // Asking again, because it grew or was not used in time, gives up the
    // approval there was.
    if (same)
      await tx
        .updateTable('workspace_requests')
        .set({ state: 'withdrawn', ended_by: accountId, ended_at: now })
        .where('id', '=', same.id)
        .execute();
    const row = await tx
      .insertInto('workspace_requests')
      .values({
        id: randomUUID(),
        account_id: accountId,
        name,
        purpose,
        source_id: sourceId,
        item_count: contents?.items ?? 0,
        file_count: contents?.files ?? 0,
        file_bytes: contents?.bytes ?? 0,
        state: 'waiting',
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toOutput(row);
  });

const lockRequest = (tx: Tx, id: string) =>
  tx
    .selectFrom('workspace_requests')
    .selectAll()
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();

/**
 * Ends a request. When it is being moved in, what is here of it goes too, and
 * the workspace stays on the device it comes from.
 */
const endRequest = async (
  tx: Tx,
  row: Row,
  end: { state: 'withdrawn' | 'revoked'; ended_by: string; reason?: string }
) => {
  const workspaceId = row.state === 'moving' ? row.workspace_id : null;
  if (workspaceId)
    await tx
      .deleteFrom('workspaces')
      .where('id', '=', workspaceId)
      .where('status', '=', WorkspaceStatus.Moving)
      .execute();
  await tx
    .updateTable('workspace_requests')
    .set({
      ...end,
      ended_at: new Date(),
      ...(workspaceId && { workspace_id: null }),
    })
    .where('id', '=', row.id)
    .execute();
  return { workspaceId };
};

const cleanAfter = async <T extends string>(
  result: { workspaceId: string | null } | T
): Promise<T | null> => {
  if (typeof result === 'string') return result;
  if (result.workspaceId) await cleanDeletedWorkspace(result.workspaceId);
  return null;
};

export const withdrawWorkspaceRequest = async (
  accountId: string,
  id: string
): Promise<'withdrawn' | WorkspaceRequestRefusal> => {
  const result = await database.transaction().execute(async (tx) => {
    const row = await lockRequest(tx, id);
    // The request of somebody else is not told apart from one that never was.
    if (!row || row.account_id !== accountId) return 'missing';
    if (row.state === 'withdrawn') return 'withdrawn';
    if (!['waiting', 'approved', 'moving'].includes(row.state))
      return 'changed';
    return endRequest(tx, row, { state: 'withdrawn', ended_by: accountId });
  });
  return (await cleanAfter(result)) ?? 'withdrawn';
};

const isAdministrator = (tx: Tx, accountId: string) =>
  canDelegateManagement(tx, accountId, null);

/** Null for those who do not administer the server. */
export const listWorkspaceRequests = (
  actorId: string,
  list: 'waiting' | 'history',
  after?: string
): Promise<WorkspaceRequestPage | null> =>
  database.transaction().execute(async (tx) => {
    if (!(await isAdministrator(tx, actorId))) return null;
    if (!areWorkspaceRequestsEnabled())
      return { enabled: false, waiting: 0, items: [], nextCursor: null };
    const { count } = await tx
      .selectFrom('workspace_requests')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('state', '=', 'waiting')
      .executeTakeFirstOrThrow();
    const isWaiting = list === 'waiting';
    const rows = await tx
      .selectFrom('workspace_requests as request')
      .leftJoin('accounts as account', 'account.id', 'request.account_id')
      .leftJoin('accounts as decider', 'decider.id', 'request.decided_by')
      .leftJoin('accounts as ender', 'ender.id', 'request.ended_by')
      .selectAll('request')
      .select([
        'account.name as account_name',
        'account.email as account_email',
        'decider.name as decider_name',
        'ender.name as ender_name',
      ])
      .where('request.state', isWaiting ? '=' : '!=', 'waiting')
      // The longest wait comes first, and in the history the newest.
      .$if(after !== undefined, (query) =>
        query.where('request.sequence', isWaiting ? '>' : '<', after!)
      )
      .orderBy('request.sequence', isWaiting ? 'asc' : 'desc')
      .limit(pageSize + 1)
      .execute();
    const shown = rows.slice(0, pageSize);
    return {
      enabled: true,
      waiting: Number(count),
      items: shown.map(
        (row): AdministeredWorkspaceRequest => ({
          ...toOutput(row),
          account: {
            id: row.account_id,
            name: row.account_name,
            email: row.account_email,
          },
          decidedBy: row.decided_by
            ? { id: row.decided_by, name: row.decider_name }
            : null,
          endedBy: row.ended_by
            ? { id: row.ended_by, name: row.ender_name }
            : null,
        })
      ),
      nextCursor: rows.length > pageSize ? shown.at(-1)!.sequence : null,
    };
  });

const allowance = (row: Row) => ({
  allowed_items: Math.max(
    Math.ceil(Number(row.item_count) * growth.share),
    Number(row.item_count) + growth.items
  ),
  allowed_bytes: Math.max(
    Math.ceil(Number(row.file_bytes) * growth.share),
    Number(row.file_bytes) + growth.bytes
  ),
});

const checkWaiting = async (
  tx: Tx,
  actorId: string,
  id: string
): Promise<Row | WorkspaceRequestRefusal> => {
  if (!areWorkspaceRequestsEnabled()) return 'disabled';
  if (!(await isAdministrator(tx, actorId))) return 'denied';
  const row = await lockRequest(tx, id);
  if (!row) return 'missing';
  return row.state === 'waiting' ? row : 'changed';
};

/**
 * Approves a request. An empty workspace is created in the same transaction, so
 * one approval never makes two. One that is on a device now is moved in later,
 * and until then nothing exists here but the permission for it.
 */
export const approveWorkspaceRequest = async (
  actorId: string,
  id: string
): Promise<'approved' | WorkspaceRequestRefusal> => {
  const request = await database
    .selectFrom('workspace_requests')
    .select(['account_id', 'name', 'source_id'])
    .where('id', '=', id)
    .executeTakeFirst();
  const account =
    request &&
    (await database
      .selectFrom('accounts')
      .selectAll()
      .where('id', '=', request.account_id)
      .executeTakeFirst());
  // What is missing is only told to an administrator.
  if (!account)
    return database.transaction().execute(async (tx) => {
      const row = await checkWaiting(tx, actorId, id);
      return typeof row === 'string' ? row : 'inactive';
    });
  const decision = () => ({ decided_by: actorId, decided_at: new Date() });

  if (request.source_id !== null)
    return database.transaction().execute(async (tx) => {
      const row = await checkWaiting(tx, actorId, id);
      if (typeof row === 'string') return row;
      const decided = decision();
      const expires = new Date(decided.decided_at);
      expires.setDate(expires.getDate() + daysToUse);
      await tx
        .updateTable('workspace_requests')
        .set({
          state: 'approved',
          ...decided,
          ...allowance(row),
          expires_at: expires,
        })
        .where('id', '=', id)
        .execute();
      return 'approved';
    });

  let refusal: WorkspaceRequestRefusal = 'inactive';
  const created = await createWorkspace(
    account,
    { name: request.name, kind: 'team' },
    {
      isApproved: true,
      authorize: async (tx) => {
        // In the order in which asking takes them.
        const isActive = !!(await lockAccount(tx, account.id));
        const row = await checkWaiting(tx, actorId, id);
        if (typeof row === 'string') refusal = row;
        return typeof row !== 'string' && isActive;
      },
      onCreated: async (tx, { workspaceId }) => {
        await tx
          .updateTable('workspace_requests')
          .set({ state: 'done', ...decision(), workspace_id: workspaceId })
          .where('id', '=', id)
          .execute();
      },
    }
  );
  return created && typeof created !== 'string' ? 'approved' : refusal;
};

export const returnWorkspaceRequest = (
  actorId: string,
  id: string,
  reason: string
): Promise<'returned' | WorkspaceRequestRefusal> =>
  database.transaction().execute(async (tx) => {
    const row = await checkWaiting(tx, actorId, id);
    if (typeof row === 'string') return row;
    await tx
      .updateTable('workspace_requests')
      .set({
        state: 'returned',
        reason,
        decided_by: actorId,
        decided_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    return 'returned';
  });

/** Takes back an approval, and stops the move that uses it. */
export const revokeWorkspaceRequest = async (
  actorId: string,
  id: string,
  reason: string
): Promise<'revoked' | WorkspaceRequestRefusal> => {
  const result = await database.transaction().execute(async (tx) => {
    if (!areWorkspaceRequestsEnabled()) return 'disabled';
    if (!(await isAdministrator(tx, actorId))) return 'denied';
    const row = await lockRequest(tx, id);
    if (!row) return 'missing';
    if (row.state !== 'approved' && row.state !== 'moving') return 'changed';
    return endRequest(tx, row, { state: 'revoked', reason, ended_by: actorId });
  });
  return (await cleanAfter(result)) ?? 'revoked';
};

/**
 * The approval a workspace on a device is moved in with, locked until the
 * transaction ends. Null unless it can be used right now by this account.
 */
export const lockUsableApproval = async (
  tx: Tx,
  accountId: string,
  id: string
): Promise<Row | null> => {
  if (!areWorkspaceRequestsEnabled()) return null;
  const row = await lockRequest(tx, id);
  return row &&
    row.account_id === accountId &&
    row.state === 'approved' &&
    !isExpired(row)
    ? row
    : null;
};
