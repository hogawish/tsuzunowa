import { timingSafeEqual } from 'node:crypto';

import { sql, type Transaction } from 'kysely';

import {
  AccountStatus,
  hasWorkspaceRole,
  WorkspaceStatus,
  type SpaceAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  activeMember,
  recordAgentEvent,
  readAgentCredential,
} from '@colanode/server/lib/agent-keys';
import { setTransactionActor } from '@colanode/server/lib/change-actor';
import { currentKeyUse } from '@colanode/server/lib/request-address';
import { isServerOperator } from '@colanode/server/lib/server-operators';
import { areKeysPaused } from '@colanode/server/lib/sign-in-provider/settings';

type Tx = Transaction<DatabaseSchema>;
export const managementMetadata = [
  'id',
  'account_id',
  'workspace_id',
  'purpose',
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
  return !!account && (await isServerOperator(accountId, tx));
}

export async function membershipGrant(
  tx: Tx,
  accountId: string,
  workspaceId: string | null
) {
  if (!workspaceId) return null;
  const member = await activeMember(tx, accountId, workspaceId);
  if (!member) return null;
  const grant = await tx
    .selectFrom('agent_membership_delegations')
    .select(['enabled', 'grant_id', 'membership_version', 'managed_space_ids'])
    .where('account_id', '=', accountId)
    .where('workspace_id', '=', workspaceId)
    .forShare()
    .executeTakeFirst();
  return grant?.enabled &&
    grant.membership_version === member.membership_version
    ? { ...grant, userId: member.id }
    : null;
}

export type ManagementActor = {
  id: string;
  account_id: string;
  workspace_id: string | null;
  purpose: 'access' | 'membership' | 'backup-status';
  managedSpaceIds: string[];
  membershipUserId: string | null;
};

export function canManageMembershipSpace(
  manager: ManagementActor,
  spaceId: string,
  attributes: SpaceAttributes
) {
  return (
    (manager.membershipUserId !== null &&
      attributes.collaborators[manager.membershipUserId] === 'admin') ||
    manager.managedSpaceIds.includes(spaceId)
  );
}

// Restoring an old membership can also restore retained direct, shared-page
// and group ACLs. Require authority over their enclosing Spaces as well.
export async function canReactivateMembership(
  tx: Tx,
  manager: ManagementActor,
  workspaceId: string,
  userId: string
) {
  const direct = await tx
    .selectFrom('nodes')
    .select('root_id')
    .where('workspace_id', '=', workspaceId)
    .where(
      sql<boolean>`coalesce(attributes->'collaborators','{}'::jsonb) ? ${userId}`
    )
    .forShare()
    .execute();
  const shared = await tx
    .selectFrom('page_shares as s')
    .innerJoin('nodes as n', 'n.id', 's.page_id')
    .select('n.root_id')
    .where('s.viewer_id', '=', userId)
    .where('n.workspace_id', '=', workspaceId)
    .forShare(['s', 'n'])
    .execute();
  const groups = await tx
    .selectFrom('workspace_group_members as m')
    .innerJoin('workspace_group_grants as g', (join) =>
      join
        .onRef('m.group_id', '=', 'g.group_id')
        .onRef('m.workspace_id', '=', 'g.workspace_id')
    )
    .innerJoin('nodes as n', (join) =>
      join
        .onRef('n.id', '=', 'g.target_id')
        .onRef('n.workspace_id', '=', 'g.workspace_id')
    )
    .select('n.root_id')
    .where('m.workspace_id', '=', workspaceId)
    .where('m.user_id', '=', userId)
    .forShare(['m', 'g', 'n'])
    .execute();
  const ids = [
    ...new Set([...direct, ...shared, ...groups].map((item) => item.root_id)),
  ];
  if (!ids.length) return true;
  const roots = await tx
    .selectFrom('nodes')
    .select(['id', 'attributes'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', ids)
    .forShare()
    .execute();
  return (
    roots.length === ids.length &&
    roots.every(
      (root) =>
        root.attributes.type === 'space' &&
        canManageMembershipSpace(manager, root.id, root.attributes)
    )
  );
}

// What each kind of request accepts. A key for the backup status opens only that.
const acceptedPurposes = {
  access: ['access'],
  membership: ['membership'],
  either: ['access', 'membership'],
  'backup-status': ['access', 'backup-status'],
} satisfies Record<string, ManagementActor['purpose'][]>;

export async function withManagementKey<T>(
  authorization: string | undefined,
  workspaceId: string | null,
  work: (tx: Tx, key: ManagementActor) => Promise<T>,
  purpose: keyof typeof acceptedPurposes = 'access'
): Promise<T | null> {
  const credential = readAgentCredential(authorization, true);
  const accepted: ManagementActor['purpose'][] = acceptedPurposes[purpose];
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
      !accepted.includes(key.purpose) ||
      (key.workspace_id !== null && key.workspace_id !== workspaceId) ||
      !timingSafeEqual(
        Buffer.from(key.secret_hash, 'hex'),
        Buffer.from(credential.hash, 'hex')
      )
    )
      return null;
    if (await areKeysPaused(tx, key.account_id)) return null;
    const grant =
      key.purpose === 'membership'
        ? await membershipGrant(tx, key.account_id, key.workspace_id)
        : null;
    if (key.purpose === 'membership') {
      if (
        !grant ||
        key.membership_grant_id !== grant.grant_id ||
        key.membership_version !== grant.membership_version
      )
        return null;
    } else if (key.workspace_id !== null) {
      const member = await activeMember(tx, key.account_id, key.workspace_id);
      if (
        !member ||
        !hasWorkspaceRole(member.role, 'admin') ||
        member.membership_version !== key.membership_version
      )
        return null;
    } else if (!(await canDelegateManagement(tx, key.account_id, null)))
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
    await setTransactionActor(tx, {
      type: 'management_key',
      accountId: key.account_id,
      keyId: key.id,
    });
    const result = await work(tx, {
      ...key,
      managedSpaceIds: grant?.managed_space_ids ?? [],
      membershipUserId: grant?.userId ?? null,
    });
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
      .set(currentKeyUse())
      .where('id', '=', key.id)
      .execute();
    return result;
  });
}
