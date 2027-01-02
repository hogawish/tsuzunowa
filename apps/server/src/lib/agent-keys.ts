import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import { sql, type Transaction, type Selectable } from 'kysely';
import { z } from 'zod/v4';

import {
  AccountStatus,
  UserStatus,
  WorkspaceStatus,
  extractNodeRole,
  hasNodeRole,
  type NodeRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import { isArchived } from '@colanode/server/lib/archive-filter';
import { setTransactionActor } from '@colanode/server/lib/change-actor';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import { mapNode } from '@colanode/server/lib/nodes';
import { currentKeyUse } from '@colanode/server/lib/request-address';
import { areKeysPaused } from '@colanode/server/lib/sign-in-provider/settings';
import type { WorkspaceContext } from '@colanode/server/types/api';

export const agentId = z.string().regex(/^[a-z0-9]{28}$/);
export const agentScopes = z
  .record(agentId, z.enum(['read', 'write']))
  .refine(
    (value) => Object.keys(value).length > 0 && Object.keys(value).length <= 100
  );
export type AgentScopes = z.infer<typeof agentScopes>;

type Tx = Transaction<DatabaseSchema>;
export const keyMetadata = [
  'id',
  'name',
  'account_id',
  'workspace_id',
  'scopes',
  'allow_workspace_creation',
  'allow_space_creation',
  'created_workspace_scopes',
  'primary_scope_revoked_at',
  'claimed_at',
  'created_at',
  'expires_at',
  'revoked_at',
  'last_used_at',
] as const;
type KeyMetadata = Pick<
  Selectable<DatabaseSchema['agent_keys']>,
  (typeof keyMetadata)[number]
>;

export function hasGlobalAgentAuthority(
  key: Pick<
    KeyMetadata,
    'allow_workspace_creation' | 'created_workspace_scopes'
  >
) {
  return (
    key.allow_workspace_creation ||
    Object.keys(key.created_workspace_scopes).length > 0
  );
}

export function agentWorkspaceIds(
  key: Pick<
    KeyMetadata,
    | 'workspace_id'
    | 'primary_scope_revoked_at'
    | 'scopes'
    | 'created_workspace_scopes'
  >
) {
  return [
    ...(!key.primary_scope_revoked_at &&
    agentScopes.safeParse(key.scopes).success
      ? [key.workspace_id]
      : []),
    ...Object.keys(key.created_workspace_scopes)
      .filter(
        (id) => agentScopes.safeParse(key.created_workspace_scopes[id]).success
      )
      .sort(),
  ];
}

export function projectWorkspaceKeyMetadata(
  key: KeyMetadata,
  workspaceId: string
): KeyMetadata {
  const primary = key.workspace_id === workspaceId;
  const primaryRevoked = primary ? key.primary_scope_revoked_at : null;
  return {
    ...key,
    workspace_id: workspaceId,
    scopes: primary ? key.scopes : key.created_workspace_scopes[workspaceId]!,
    created_workspace_scopes: {},
    allow_workspace_creation: false,
    primary_scope_revoked_at: primaryRevoked,
    revoked_at: key.revoked_at ?? primaryRevoked,
  };
}

export async function workspaceKeyMetadata(tx: Tx, workspaceId: string) {
  const keys = await tx
    .selectFrom('agent_keys')
    .select(keyMetadata)
    .where((eb) =>
      eb.or([
        eb('workspace_id', '=', workspaceId),
        sql<boolean>`created_workspace_scopes ? ${workspaceId}`,
      ])
    )
    .orderBy('created_at', 'desc')
    .execute();
  return keys.map((key) => projectWorkspaceKeyMetadata(key, workspaceId));
}

export async function revokeWorkspaceAgentGrant(
  tx: Tx,
  key: KeyMetadata,
  workspaceId: string,
  actor: string
) {
  if (key.workspace_id !== workspaceId) {
    if (!key.created_workspace_scopes[workspaceId]) return false;
    const scopes = { ...key.created_workspace_scopes };
    delete scopes[workspaceId];
    await tx
      .updateTable('agent_keys')
      .set({ created_workspace_scopes: JSON.stringify(scopes) })
      .where('id', '=', key.id)
      .execute();
  } else {
    if (key.revoked_at || key.primary_scope_revoked_at) return true;
    if (!hasGlobalAgentAuthority(key)) {
      await tx
        .updateTable('agent_keys')
        .set({ revoked_at: new Date() })
        .where('id', '=', key.id)
        .execute();
      await recordAgentEvent(tx, key.id, workspaceId, actor, 'revoked');
      return true;
    }
    await tx
      .updateTable('agent_keys')
      .set({ primary_scope_revoked_at: new Date() })
      .where('id', '=', key.id)
      .execute();
  }
  await recordAgentEvent(
    tx,
    key.id,
    workspaceId,
    actor,
    'workspace.scope.revoked'
  );
  return true;
}

const hash = (secret: string) =>
  createHash('sha256').update(secret).digest('hex');

export function newAgentCredential(
  id: string = randomUUID(),
  prefix = 'tzn_agent_'
) {
  const secret = randomBytes(32).toString('base64url');
  return {
    id,
    token: prefix + id + '.' + secret,
    secretHash: hash(secret),
  };
}

export function readAgentCredential(
  authorization?: string,
  management = false
) {
  const match =
    /^Bearer (tzn_agent_|tzn_manage_)([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(
      authorization ?? ''
    );
  if (
    !match ||
    match[1] !== (management ? 'tzn_manage_' : 'tzn_agent_') ||
    !z.uuid().safeParse(match[2]).success
  )
    return null;
  return { id: match[2]!, hash: hash(match[3]!) };
}

export async function activeMember(
  tx: Tx,
  accountId: string,
  workspaceId: string,
  lockWorkspace = false
) {
  const row = await tx
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .select(['users.id', 'users.role', 'workspaces.agent_access_enabled'])
    .where('users.account_id', '=', accountId)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('accounts.status', '=', AccountStatus.Active)
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .forShare(['users', 'accounts'])
    .$if(lockWorkspace, (q) => q.forUpdate('workspaces'))
    .$if(!lockWorkspace, (q) => q.forShare('workspaces'))
    .executeTakeFirst();
  if (!row) return undefined;
  // The user row is held under a share lock. Member removal advances this
  // epoch within the same transaction, so the current generation cannot race.
  const epoch = await tx
    .selectFrom('agent_membership_epochs')
    .select('version')
    .where('workspace_id', '=', workspaceId)
    .where('account_id', '=', accountId)
    .executeTakeFirst();
  return { ...row, membership_version: epoch?.version ?? 0 };
}

export async function agentContext(
  tx: Tx,
  accountId: string,
  workspaceId: string,
  lockWorkspace = false
): Promise<(WorkspaceContext & { membershipVersion: number }) | null> {
  const member = await activeMember(tx, accountId, workspaceId, lockWorkspace);
  if (!member?.agent_access_enabled) return null;
  return {
    id: workspaceId,
    status: WorkspaceStatus.Active,
    membershipVersion: member.membership_version,
    user: {
      id: member.id,
      accountId,
      role: member.role,
      groupRoles: await getUserSpaceGroupRoles(
        workspaceId,
        member.id,
        tx,
        true
      ),
    },
  };
}

export async function agentContextForKey(
  tx: Tx,
  key: Pick<
    Selectable<DatabaseSchema['agent_keys']>,
    'account_id' | 'workspace_id' | 'membership_version'
  >,
  workspaceId: string,
  lockWorkspace = false
) {
  const context = await agentContext(
    tx,
    key.account_id,
    workspaceId,
    lockWorkspace
  );
  // Generated Workspaces are new memberships at version zero. A key never
  // attaches a generated grant to an existing Workspace.
  const expected =
    workspaceId === key.workspace_id ? key.membership_version : 0;
  return context?.membershipVersion === expected ? context : null;
}

// Follow live parent edges, locking each row against concurrent moves and ACL writes.
export async function agentTree(tx: Tx, workspaceId: string, nodeId: string) {
  const tree: SelectNode[] = [];
  const seen = new Set<string>();
  let current: string | null = nodeId;
  while (current !== null) {
    if (seen.has(current) || seen.size >= 256) return null;
    seen.add(current);
    const row: SelectNode | undefined = await tx
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', current)
      .where('workspace_id', '=', workspaceId)
      .forShare()
      .executeTakeFirst();
    if (!row) return null;
    tree.unshift(row);
    current = row.parent_id;
  }
  const root = tree[0];
  if (root?.type !== 'space' || root.id !== root.root_id) return null;
  // Reject inconsistent paths and records before interpreting the node model.
  if (tree.some((row) => row.root_id !== root.id)) return null;
  const leaf = tree.at(-1)!;
  if (
    leaf.type === 'record' &&
    (tree.at(-2)?.type !== 'database' ||
      leaf.attributes.type !== 'record' ||
      leaf.attributes.databaseId !== leaf.parent_id)
  )
    return null;
  return tree;
}

export function treeRole(
  tree: SelectNode[],
  workspace: WorkspaceContext
): NodeRole | null {
  // The Space itself must grant access. Page-only grants remain in the normal client.
  const root = tree[0]!;
  const rootRole = extractNodeRole(
    mapNode(root),
    workspace.user.id,
    workspace.user.groupRoles
  );
  if (!rootRole || !hasNodeRole(rootRole, 'viewer')) return null;
  return extractNodeRole(
    tree.map(mapNode),
    workspace.user.id,
    workspace.user.groupRoles
  );
}

export async function validAgentScopes(
  tx: Tx,
  workspace: WorkspaceContext,
  scopes: AgentScopes
) {
  for (const [spaceId, access] of Object.entries(scopes)) {
    const tree = await agentTree(tx, workspace.id, spaceId);
    const role = tree && tree.length === 1 && treeRole(tree, workspace);
    if (!role || !hasNodeRole(role, access === 'write' ? 'editor' : 'viewer'))
      return false;
  }
  return true;
}

export async function lockAgentKey(
  tx: Tx,
  credential: NonNullable<ReturnType<typeof readAgentCredential>>
) {
  const key = await tx
    .selectFrom('agent_keys')
    .selectAll()
    .where('id', '=', credential.id)
    .forUpdate()
    .executeTakeFirst();
  if (
    !key ||
    key.revoked_at ||
    !key.claimed_at ||
    !key.secret_hash ||
    key.expires_at <= new Date() ||
    !timingSafeEqual(
      Buffer.from(key.secret_hash, 'hex'),
      Buffer.from(credential.hash, 'hex')
    )
  )
    return null;
  if (await areKeysPaused(tx, key.account_id)) return null;
  await setTransactionActor(tx, {
    type: 'agent_key',
    accountId: key.account_id,
    keyId: key.id,
  });
  return key;
}

export async function withAgentKey<T>(
  authorization: string | undefined,
  workspaceId: string,
  work: (
    tx: Tx,
    workspace: WorkspaceContext,
    scopes: AgentScopes,
    keyId: string
  ) => Promise<T>,
  lockWorkspace = false
): Promise<T | null> {
  const credential = readAgentCredential(authorization);
  if (!credential) return null;
  return database.transaction().execute(async (tx) => {
    const key = await lockAgentKey(tx, credential);
    if (!key) return null;
    if (workspaceId === key.workspace_id && key.primary_scope_revoked_at)
      return null;
    const workspace = await agentContextForKey(
      tx,
      key,
      workspaceId,
      lockWorkspace
    );
    if (!workspace) return null;
    const effective =
      workspaceId === key.workspace_id
        ? key.scopes
        : key.created_workspace_scopes[workspaceId];
    const scopes = agentScopes.safeParse(effective);
    if (!scopes.success) return null;
    const result = await work(tx, workspace, scopes.data, key.id);
    await recordAgentEvent(
      tx,
      key.id,
      workspaceId,
      key.account_id,
      result === null ? 'request.denied' : 'request.completed'
    );
    await tx
      .updateTable('agent_keys')
      .set(currentKeyUse())
      .where('id', '=', key.id)
      .execute();
    return result;
  });
}

/**
 * A person's edit to an archive is kept, as it may have been typed before they
 * could know. An agent hears of it at once and has lost nothing.
 */
export class AgentArchivedError extends Error {
  // The upload server reads its answer from these two.
  readonly status_code = 409;
  readonly body: string;

  constructor() {
    super(
      'Nothing was written. This is archived. Restore it in the app before writing to it.'
    );
    this.body = JSON.stringify({ message: this.message });
  }
}

/** A lock is there against mistakes, and an agent hears of it at once too. */
export class AgentLockedError extends Error {
  constructor(type: 'page' | 'record') {
    super(
      `Nothing was written. This ${type} is locked. Ask someone who can edit it to unlock it in the app before writing to it.`
    );
  }
}

/**
 * For what changes the page itself. What is made inside it leaves the page as
 * it is, and has a lock of its own.
 */
export const refuseLockedPage = (leaf: SelectNode) => {
  if (
    (leaf.attributes.type === 'page' || leaf.attributes.type === 'record') &&
    leaf.attributes.locked
  )
    throw new AgentLockedError(leaf.attributes.type);
};

export async function authorizedAgentTree(
  tx: Tx,
  workspace: WorkspaceContext,
  scopes: AgentScopes,
  nodeId: string,
  write = false
) {
  const tree = await agentTree(tx, workspace.id, nodeId);
  if (!tree) return null;
  const scope = scopes[tree[0]!.id];
  if (!scope || (write && scope !== 'write')) return null;
  const role = treeRole(tree, workspace);
  if (!role || !hasNodeRole(role, write ? 'editor' : 'viewer')) return null;
  if (write) {
    const { archived } = await tx
      .selectNoFrom(isArchived(sql`${nodeId}::varchar`).as('archived'))
      .executeTakeFirstOrThrow();
    if (archived) throw new AgentArchivedError();
  }
  return tree;
}

export function recordAgentEvent(
  tx: Tx,
  keyId: string,
  workspaceId: string | null,
  actor: string,
  action: string
) {
  return tx
    .insertInto('agent_key_events')
    .values({
      id: randomUUID(),
      key_id: keyId,
      workspace_id: workspaceId,
      actor_account_id: actor,
      action,
      created_at: new Date(),
    })
    .execute();
}
