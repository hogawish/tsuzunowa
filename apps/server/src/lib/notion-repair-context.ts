import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { Transaction } from 'kysely';

import {
  AccountStatus,
  extractNodeCollaborators,
  extractNodeRole,
  getNodeModel,
  richTextContentSchema,
  UserStatus,
  WorkspaceStatus,
  type Node,
  type NodeAttributes,
  type WorkspaceRole,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import {
  fetchNodeTree,
  fetchNodeUpdates,
  mapNode,
  persistNodeUpdate,
} from '@colanode/server/lib/nodes';
import { getPageAncestors } from '@colanode/server/lib/page-shares';
import type { AccountContext } from '@colanode/server/types/api';
import type { Event } from '@colanode/server/types/events';

export class NotionRepairError extends Error {
  constructor(
    readonly status: 403 | 409,
    message: string
  ) {
    super(message);
  }
}
export const repairUnavailable = () =>
  new NotionRepairError(
    403,
    'You do not have access to repair the selected content.'
  );
export const repairConflict = (message: string) =>
  new NotionRepairError(409, message);
export const repairHash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function readRepairUser(
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  account: AccountContext,
  lock: boolean
) {
  const membership = trx
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .innerJoin('devices', 'devices.account_id', 'accounts.id')
    .select(['users.id', 'users.role'])
    .where('users.account_id', '=', account.id)
    .where('devices.id', '=', account.deviceId)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .where('accounts.status', '=', AccountStatus.Active);
  const member = await (
    lock
      ? membership.forShare(['users', 'workspaces', 'accounts', 'devices'])
      : membership
  ).executeTakeFirst();
  if (!member) return null;
  return {
    id: member.id,
    role: member.role as WorkspaceRole,
    workspaceId,
    accountId: account.id,
    groupRoles: await getUserSpaceGroupRoles(workspaceId, member.id, trx, lock),
  };
}

export type RepairContext = {
  trx: Transaction<DatabaseSchema>;
  user: NonNullable<Awaited<ReturnType<typeof readRepairUser>>>;
  lock: boolean;
};

export type RepairPreview = {
  status: 'ready' | 'already-applied' | 'blocked';
  version: unknown;
  details: Record<string, unknown>;
  apply?: () => Promise<Event[]>;
};

export async function readRepairNode(ctx: RepairContext, id: string) {
  const tree = await fetchNodeTree(id, ctx.trx, ctx.lock);
  const row = tree.at(-1);
  if (
    row?.id !== id ||
    tree.some((node) => node.workspace_id !== ctx.user.workspaceId)
  )
    throw repairUnavailable();
  const { allowed } = await ctx.trx
    .selectNoFrom(chatPolicyAllowsNode(id, ctx.user.workspaceId).as('allowed'))
    .executeTakeFirstOrThrow();
  const nodes = tree.map(mapNode);
  if (!allowed || !extractNodeRole(nodes, ctx.user.id, ctx.user.groupRoles))
    throw repairUnavailable();
  return { row, tree, nodes, node: mapNode(row) };
}

export async function sameRepairAccess(
  ctx: RepairContext,
  left: Node[],
  right: Node[]
) {
  if (
    left[0]?.id !== right[0]?.id ||
    !isDeepStrictEqual(
      extractNodeCollaborators(left),
      extractNodeCollaborators(right)
    )
  ) {
    return false;
  }
  const leftPages = new Set(getPageAncestors(left));
  const rightPages = new Set(getPageAncestors(right));
  const changed = [...leftPages]
    .filter((id) => !rightPages.has(id))
    .concat([...rightPages].filter((id) => !leftPages.has(id)));
  if (!changed.length) return true;

  // A changed sharing boundary can affect users outside the Space, including
  // guests who have a pending invitation. Keep that change out of this repair.
  const individuals = ctx.trx
    .selectFrom('page_shares')
    .select('page_id')
    .where('page_id', 'in', changed);
  const groups = ctx.trx
    .selectFrom('workspace_group_grants')
    .select('target_id')
    .where('workspace_id', '=', ctx.user.workspaceId)
    .where('target_id', 'in', changed);
  const invites = ctx.trx
    .selectFrom('page_invitations')
    .select('page_id')
    .where('page_id', 'in', changed);
  return !(
    (await (
      ctx.lock ? individuals.forShare() : individuals
    ).executeTakeFirst()) ||
    (await (ctx.lock ? groups.forShare() : groups).executeTakeFirst()) ||
    (await (ctx.lock ? invites.forShare() : invites).executeTakeFirst())
  );
}

export async function readRepairBody(ctx: RepairContext, id: string) {
  const query = ctx.trx
    .selectFrom('documents')
    .select(['content', 'revision'])
    .where('id', '=', id)
    .where('workspace_id', '=', ctx.user.workspaceId);
  const row = await (ctx.lock ? query.forShare() : query).executeTakeFirst();
  const parsed = richTextContentSchema.safeParse(
    row?.content ?? { type: 'rich_text', blocks: {} }
  );
  if (!parsed.success)
    throw repairConflict(
      'The document does not contain a readable rich-text body.'
    );
  return { content: parsed.data, revision: row?.revision ?? null };
}

export async function repairDocumentState(
  ctx: RepairContext,
  id: string,
  before: Awaited<ReturnType<typeof readRepairBody>>
) {
  const ydoc = new YDoc(null, id);
  const updates = await ctx.trx
    .selectFrom('document_updates')
    .select('data')
    .where('workspace_id', '=', ctx.user.workspaceId)
    .where('document_id', '=', id)
    .execute();
  for (const { data } of updates) ydoc.applyUpdate(data);
  if (
    before.revision !== null &&
    !isDeepStrictEqual(
      richTextContentSchema.parse(ydoc.getObject()),
      before.content
    )
  )
    throw repairConflict(
      'The stored document does not match its collaborative state.'
    );
  return ydoc;
}

export async function persistRepairAttributes(
  ctx: RepairContext,
  node: SelectNode,
  attributes: NodeAttributes
) {
  const schema = getNodeModel(node.type).attributesSchema;
  const ydoc = new YDoc();
  for (const update of await fetchNodeUpdates(node.id, ctx.trx))
    ydoc.applyUpdate(update.data);
  const current = schema.safeParse(ydoc.getObject());
  if (
    !current.success ||
    !isDeepStrictEqual(current.data, schema.parse(node.attributes))
  )
    throw repairConflict(
      'The stored item does not match its collaborative state.'
    );
  const delta = ydoc.update(schema, attributes);
  if (!delta)
    throw repairConflict('The selected item changed during the repair.');
  await persistNodeUpdate(
    ctx.trx,
    node,
    ctx.user.id,
    ydoc.getObject<NodeAttributes>(),
    delta
  );
  return {
    type: 'node.updated',
    nodeId: node.id,
    rootId: node.root_id,
    workspaceId: ctx.user.workspaceId,
  } satisfies Event;
}
