import { type Selectable, sql, type Transaction } from 'kysely';

import {
  AccountStatus,
  generateId,
  IdType,
  type NodeAttributes,
  type NodeType,
  type WorkspaceMovePermission,
  type WorkspaceMoveStart,
  type WorkspaceOutput,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { canCreateWorkspace } from '@colanode/server/lib/creation-policy';
import { eventBus } from '@colanode/server/lib/event-bus';
import { isServerOperator } from '@colanode/server/lib/server-operators';
import { cleanDeletedWorkspace } from '@colanode/server/lib/workspace-deletion';
import { lockUsableApproval } from '@colanode/server/lib/workspace-requests';
import {
  insertOwnedWorkspace,
  toWorkspaceOutput,
} from '@colanode/server/lib/workspaces';

type Tx = Transaction<DatabaseSchema>;
type MoveRow = Selectable<DatabaseSchema['workspace_moves']>;

/** What is counted when a device says how much it has. */
const itemTypes: NodeType[] = ['space', 'page', 'folder', 'database', 'record'];
const movedTypes = new Set<NodeType>([...itemTypes, 'database_view', 'file']);

export type WorkspaceMoveRefusal =
  | 'inactive'
  | 'denied'
  | 'missing'
  | 'not-approved'
  | 'too-large'
  | 'opened';

export const readMovePermission = async (
  accountId: string,
  tx?: Tx
): Promise<WorkspaceMovePermission> => {
  if (config.workspace.creation === 'managed')
    return (await isServerOperator(accountId, tx)) ? 'free' : 'ask';
  return (await canCreateWorkspace(accountId, tx)) ? 'free' : 'no';
};

const lockMove = (tx: Tx, accountId: string, moveId: string) =>
  tx
    .selectFrom('workspace_moves')
    .selectAll()
    .where('account_id', '=', accountId)
    .where('move_id', '=', moveId)
    .forUpdate()
    .executeTakeFirst();

const describe = (
  ...[workspace, user]: Parameters<typeof toWorkspaceOutput>
): WorkspaceOutput => ({
  ...toWorkspaceOutput(workspace, user),
  // An attachment over this is named before the first one is sent.
  ...(workspace.max_file_size && { maxFileSize: workspace.max_file_size }),
});

const readOutput = async (tx: Tx, move: MoveRow): Promise<WorkspaceOutput> =>
  describe(
    await tx
      .selectFrom('workspaces')
      .selectAll()
      .where('id', '=', move.workspace_id)
      .executeTakeFirstOrThrow(),
    await tx
      .selectFrom('users')
      .selectAll()
      .where('workspace_id', '=', move.workspace_id)
      .where('account_id', '=', move.account_id)
      .executeTakeFirstOrThrow()
  );

/**
 * Makes the workspace a move goes into, without anything in it. Nobody but the
 * one who moves it learns of it before it is opened.
 */
export const startWorkspaceMove = (
  accountId: string,
  input: WorkspaceMoveStart
): Promise<WorkspaceOutput | WorkspaceMoveRefusal> =>
  database.transaction().execute(async (tx) => {
    const account = await tx
      .selectFrom('accounts')
      .selectAll()
      .where('id', '=', accountId)
      .forUpdate()
      .executeTakeFirst();
    if (account?.status !== AccountStatus.Active) return 'inactive';
    const known = await lockMove(tx, accountId, input.moveId);
    if (known) return readOutput(tx, known);
    if (input.resume) return 'missing';

    const permission = await readMovePermission(accountId, tx);
    if (permission === 'no') return 'denied';
    const approval =
      permission === 'ask' && input.requestId
        ? await lockUsableApproval(tx, accountId, input.requestId)
        : null;
    if (permission === 'ask' && approval?.source_id !== input.sourceId)
      return 'not-approved';
    if (
      approval &&
      (input.items > Number(approval.allowed_items) ||
        input.bytes > Number(approval.allowed_bytes))
    )
      return 'too-large';

    const { workspace, user } = await insertOwnedWorkspace(tx, account, {
      id: generateId(IdType.Workspace),
      userId: generateId(IdType.User),
      kind: 'team',
      name: approval ? approval.name : input.name,
      status: WorkspaceStatus.Moving,
    });
    await tx
      .insertInto('workspace_moves')
      .values({
        workspace_id: workspace.id,
        account_id: accountId,
        move_id: input.moveId,
        source_id: input.sourceId,
        request_id: approval ? approval.id : null,
        allowed_items: approval ? approval.allowed_items : null,
        allowed_bytes: approval ? approval.allowed_bytes : null,
        started_at: new Date(),
      })
      .execute();
    if (approval)
      await tx
        .updateTable('workspace_requests')
        .set({ state: 'moving', workspace_id: workspace.id })
        .where('id', '=', approval.id)
        .execute();
    return describe(workspace, user);
  });

const measure = async (db: Tx | typeof database, workspaceId: string) => {
  const { items, bytes } = await db
    .selectFrom('nodes')
    .select((eb) => [
      eb.fn.countAll<string>().filterWhere('type', 'in', itemTypes).as('items'),
      sql<string>`coalesce(sum((attributes ->> 'size')::numeric)
        filter (where type = 'file'), 0)::text`.as('bytes'),
    ])
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirstOrThrow();
  return { items: Number(items), bytes: Number(bytes) };
};

/** Says of one new node after the other whether it still belongs to the move. */
export type MoveAllowance = (attributes: NodeAttributes) => boolean;

export const readMoveAllowance = async (
  workspaceId: string
): Promise<MoveAllowance> => {
  const move = await database
    .selectFrom('workspace_moves')
    .select(['allowed_items', 'allowed_bytes'])
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  if (!move) return () => false;
  const { allowed_items: mostItems, allowed_bytes: mostBytes } = move;
  if (mostItems === null || mostBytes === null)
    return ({ type }) => movedTypes.has(type);
  const { items, bytes } = await measure(database, workspaceId);
  let itemsLeft = Number(mostItems) - items;
  let bytesLeft = Number(mostBytes) - bytes;
  return (attributes) => {
    if (!movedTypes.has(attributes.type)) return false;
    if (attributes.type === 'file') {
      if (!(attributes.size >= 0 && attributes.size <= bytesLeft)) return false;
      bytesLeft -= attributes.size;
    } else if (itemTypes.includes(attributes.type)) {
      if (itemsLeft < 1) return false;
      itemsLeft -= 1;
    }
    return true;
  };
};

/** Everything arrived. From here on it is a workspace like the others. */
export const openWorkspaceMove = async (
  accountId: string,
  moveId: string
): Promise<WorkspaceOutput | WorkspaceMoveRefusal> => {
  const result = await database.transaction().execute(async (tx) => {
    const move = await lockMove(tx, accountId, moveId);
    if (!move) return 'missing' as const;
    if (move.opened_at) return { output: await readOutput(tx, move) };
    // Two devices at once could each have stayed within the limit.
    if (move.allowed_items !== null && move.allowed_bytes !== null) {
      const { items, bytes } = await measure(tx, move.workspace_id);
      if (
        items > Number(move.allowed_items) ||
        bytes > Number(move.allowed_bytes)
      )
        return 'too-large' as const;
    }
    const now = new Date();
    await tx
      .updateTable('workspace_moves')
      .set({ opened_at: now })
      .where('workspace_id', '=', move.workspace_id)
      .execute();
    await tx
      .updateTable('workspaces')
      .set({
        status: WorkspaceStatus.Active,
        updated_at: now,
        updated_by: accountId,
      })
      .where('id', '=', move.workspace_id)
      .execute();
    if (move.request_id)
      await tx
        .updateTable('workspace_requests')
        .set({ state: 'done' })
        .where('id', '=', move.request_id)
        .execute();
    return { output: await readOutput(tx, move), isNew: true };
  });
  if (typeof result === 'string') return result;
  const { output, isNew } = result;
  if (isNew) {
    // The other devices of this person hear of it only now.
    const workspaceId = output.id;
    eventBus.publish({ type: 'workspace.created', workspaceId });
    eventBus.publish({ type: 'workspace.updated', workspaceId });
    eventBus.publish({
      type: 'user.created',
      userId: output.user.id,
      workspaceId,
      accountId,
    });
  }
  return output;
};

/**
 * Removes what was moved so far. The approval can be used again, for the next
 * move of the same workspace.
 */
export const cancelWorkspaceMove = async (
  accountId: string,
  moveId: string
): Promise<'cancelled' | WorkspaceMoveRefusal> => {
  const result = await database.transaction().execute(async (tx) => {
    const move = await lockMove(tx, accountId, moveId);
    if (!move) return 'missing' as const;
    if (move.opened_at) return 'opened' as const;
    await tx
      .deleteFrom('workspaces')
      .where('id', '=', move.workspace_id)
      .execute();
    if (move.request_id)
      await tx
        .updateTable('workspace_requests')
        .set({ state: 'approved', workspace_id: null })
        .where('id', '=', move.request_id)
        .where('state', '=', 'moving')
        .execute();
    return { workspaceId: move.workspace_id };
  });
  if (typeof result === 'string') return result;
  await cleanDeletedWorkspace(result.workspaceId);
  return 'cancelled';
};
