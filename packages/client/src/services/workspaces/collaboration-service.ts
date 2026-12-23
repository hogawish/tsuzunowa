import { SelectCollaboration } from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { SyncCollaborationData, createDebugger } from '@colanode/core';

const debug = createDebugger('desktop:service:collaboration');

export class CollaborationService {
  private readonly workspace: WorkspaceService;
  private readonly collaborations = new Map<string, SelectCollaboration>();

  constructor(workspace: WorkspaceService) {
    this.workspace = workspace;
  }

  public async init() {
    const collaborations = await this.workspace.database
      .selectFrom('collaborations')
      .selectAll()
      .execute();

    for (const collaboration of collaborations) {
      this.collaborations.set(collaboration.node_id, collaboration);
    }
  }

  public getGroupRoles(): Record<string, import('@colanode/core').NodeRole> {
    return Object.fromEntries(
      this.getActiveCollaborations().flatMap((row) =>
        row.group_role ? [[row.node_id, row.group_role]] : []
      )
    );
  }

  public getActiveCollaborations() {
    return Array.from(this.collaborations.values()).filter(
      (collaboration) => !collaboration.deleted_at
    );
  }

  public getCollaboration(nodeId: string) {
    return this.collaborations.get(nodeId);
  }

  public async syncServerCollaboration(collaboration: SyncCollaborationData) {
    debug(
      `Applying server collaboration: ${collaboration.nodeId} for workspace ${this.workspace.workspaceId}`
    );

    const upsertedCollaboration = await this.workspace.database
      .insertInto('collaborations')
      .returningAll()
      .values({
        node_id: collaboration.nodeId,
        role: collaboration.role,
        group_role: collaboration.groupRole ?? null,
        created_at: collaboration.createdAt,
        updated_at: collaboration.updatedAt,
        deleted_at: collaboration.deletedAt,
        revision: collaboration.revision,
      })
      .onConflict((oc) =>
        oc
          .columns(['node_id'])
          .doUpdateSet({
            role: collaboration.role,
            group_role: collaboration.groupRole ?? null,
            revision: collaboration.revision,
            updated_at: collaboration.updatedAt,
            deleted_at: collaboration.deletedAt,
          })
          .where('revision', '<', collaboration.revision)
      )
      .executeTakeFirst();

    if (!upsertedCollaboration) return;
    this.collaborations.set(collaboration.nodeId, upsertedCollaboration);

    if (collaboration.deletedAt) {
      this.collaborations.delete(collaboration.nodeId);
      await this.workspace.synchronizer.revokeRoot(collaboration.nodeId);
      const revokedNodes = await this.workspace.database
        .selectFrom('nodes')
        .select('id')
        .where('root_id', '=', collaboration.nodeId)
        .execute();
      // Reuse ordinary node deletion so documents, indexes, local files, and
      // node-backed queries are invalidated as well as the sidebar rows.
      for (const node of revokedNodes)
        await this.workspace.nodes.syncServerNodeDelete({
          id: node.id,
          rootId: collaboration.nodeId,
          workspaceId: this.workspace.workspaceId,
          deletedBy: collaboration.deletedBy ?? collaboration.createdBy,
          deletedAt: collaboration.deletedAt,
          revision: collaboration.revision,
        });
      // Drop cursors even when no live root synchronizer existed (e.g. reconnect).
      await this.workspace.database
        .deleteFrom('cursors')
        .where('key', 'like', collaboration.nodeId + '.%')
        .execute();

      await this.workspace.database
        .deleteFrom('nodes')
        .where('root_id', '=', collaboration.nodeId)
        .execute();

      await this.workspace.database
        .deleteFrom('node_interactions')
        .where('root_id', '=', collaboration.nodeId)
        .execute();

      await this.workspace.database
        .deleteFrom('node_reactions')
        .where('root_id', '=', collaboration.nodeId)
        .execute();

      // A later grant may have started a new synchronizer during cleanup.
      if (this.collaborations.has(collaboration.nodeId)) return;
      eventBus.publish({
        type: 'collaboration.deleted',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeId: collaboration.nodeId,
      });
    } else {
      eventBus.publish({
        type: 'collaboration.created',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeId: collaboration.nodeId,
      });
    }
  }
}
