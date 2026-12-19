import { timingSafeEqual } from 'node:crypto';

import type { Transaction } from 'kysely';

import {
  AccountStatus,
  hasWorkspaceRole,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  activeMember,
  recordAgentEvent,
  readAgentCredential,
} from '@colanode/server/lib/agent-keys';
import { config } from '@colanode/server/lib/config';

type Tx = Transaction<DatabaseSchema>;
export const managementMetadata = [
  'id',
  'account_id',
  'workspace_id',
  'name',
  'created_at',
  'expires_at',
  'revoked_at',
  'last_used_at',
] as const;

export async function canDelegateManagement(
  tx: Tx,
  accountId: string,
  workspaceId: string | null
) {
  if (workspaceId !== null) {
    const member = await activeMember(tx, accountId, workspaceId);
    return !!member && hasWorkspaceRole(member.role, 'admin');
  }
  const account = await tx
    .selectFrom('accounts')
    .select('id')
    .where('id', '=', accountId)
    .where('status', '=', AccountStatus.Active)
    .forShare()
    .executeTakeFirst();
  return (
    !!account && config.administration.operatorAccountIds.includes(accountId)
  );
}

export async function withManagementKey<T>(
  authorization: string | undefined,
  workspaceId: string | null,
  work: (
    tx: Tx,
    key: { id: string; account_id: string; workspace_id: string | null }
  ) => Promise<T>
): Promise<T | null> {
  const credential = readAgentCredential(authorization, true);
  if (!credential) return null;
  return database.transaction().execute(async (tx) => {
    const key = await tx
      .selectFrom('agent_management_keys')
      .selectAll()
      .where('id', '=', credential.id)
      .forUpdate()
      .executeTakeFirst();
    if (
      !key ||
      key.revoked_at ||
      key.expires_at <= new Date() ||
      (key.workspace_id !== null && key.workspace_id !== workspaceId) ||
      !timingSafeEqual(
        Buffer.from(key.secret_hash, 'hex'),
        Buffer.from(credential.hash, 'hex')
      ) ||
      !(await canDelegateManagement(tx, key.account_id, key.workspace_id))
    )
      return null;
    if (workspaceId !== null && key.workspace_id === null) {
      const workspace = await tx
        .selectFrom('workspaces')
        .select('id')
        .where('id', '=', workspaceId)
        .where('status', '=', WorkspaceStatus.Active)
        .forShare()
        .executeTakeFirst();
      if (!workspace) return null;
    }
    const result = await work(tx, key);
    await recordAgentEvent(
      tx,
      key.id,
      workspaceId,
      key.account_id,
      result === null || result === false
        ? 'request.denied'
        : 'request.completed'
    );
    await tx
      .updateTable('agent_management_keys')
      .set({ last_used_at: new Date() })
      .where('id', '=', key.id)
      .execute();
    return result;
  });
}
