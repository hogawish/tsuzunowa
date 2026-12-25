import type { Transaction } from 'kysely';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { mapNode } from '@colanode/client/lib/mappers';
import { fetchNodeTree } from '@colanode/client/lib/utils';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import type { PreparedNode } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { LocalNode } from '@colanode/client/types/nodes';
import { extractNodeRole, getNodeModel, WorkspaceStatus } from '@colanode/core';

function stale(): never {
  throw new MutationError(
    MutationErrorCode.PageUpdateForbidden,
    'The source or destination changed. Refresh before copying again.'
  );
}
export function checkMembership(workspace: WorkspaceService, rootId: string) {
  // The one member of a library owns all of it, and nobody grants access.
  if (workspace.readOnDemand || workspace.holdsEverything) return;
  const membership = workspace.collaborations.getCollaboration(rootId);
  if (!membership || membership.deleted_at) stale();
}
export async function checkSource(
  workspace: WorkspaceService,
  node: LocalNode,
  trx?: Transaction<WorkspaceDatabaseSchema>
) {
  checkMembership(workspace, node.rootId);
  const tree = await fetchNodeTree(trx ?? workspace.database, node.id);
  if (
    tree[0]?.id !== node.rootId ||
    tree.some((entry) => entry.rootId !== node.rootId) ||
    !extractNodeRole(
      tree,
      workspace.userId,
      workspace.collaborations.getGroupRoles()
    )
  )
    stale();
  if (!trx && !(await workspace.canReadCachedNode(node.id))) stale();
}
export async function checkAttachment(
  workspace: WorkspaceService,
  file: LocalNode,
  owner: LocalNode
) {
  if (file.parentId === owner.id) {
    if (file.rootId !== owner.rootId) stale();
    return;
  }
  if (!file.parentId || !(await workspace.canReadCachedNode(file.parentId)))
    stale();
  await checkSource(workspace, file);
}
// Network reads and byte copies can take minutes. Validate the exact inputs
// again on the same SQLite transaction that will create the new nodes.
export async function verifyCopy(
  workspace: WorkspaceService,
  trx: Transaction<WorkspaceDatabaseSchema>,
  tree: LocalNode[],
  inputs: LocalNode[],
  page: PreparedNode
) {
  const expected = new Map([...tree, ...inputs].map((node) => [node.id, node]));
  const roots = new Set([...expected.values()].map((node) => node.rootId));
  const ids = [...new Set([...expected.keys(), ...roots])];
  const current = new Map<string, LocalNode>();
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await trx
      .selectFrom('nodes')
      .selectAll()
      .where('id', 'in', ids.slice(i, i + 500))
      .execute();
    for (const row of rows) current.set(row.id, mapNode(row));
  }
  for (const input of inputs) {
    if (input.parentId && !current.has(input.parentId))
      await checkSource(workspace, input, trx);
  }
  if (workspace.status === WorkspaceStatus.Readonly) stale();
  for (const [id, node] of expected) {
    if (JSON.stringify(current.get(id)) !== JSON.stringify(node)) stale();
  }
  const groupRoles = workspace.collaborations.getGroupRoles();
  for (const rootId of roots) {
    checkMembership(workspace, rootId);
    const root = current.get(rootId);
    if (!root || !extractNodeRole(root, workspace.userId, groupRoles)) stale();
  }
  if (
    !getNodeModel(page.attributes.type).canCreate({
      tree,
      attributes: page.attributes,
      user: {
        id: workspace.userId,
        role: workspace.role,
        groupRoles,
        workspaceId: workspace.workspaceId,
        accountId: workspace.accountId,
      },
    })
  )
    stale();
}
