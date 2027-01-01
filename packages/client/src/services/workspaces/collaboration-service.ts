import { SelectCollaboration } from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { SyncCollaborationData, createDebugger } from '@colanode/core';

const debug = createDebugger('desktop:service:collaboration');

const REMOVE_BATCH = 100;

type RevokedRoot = {
  nodeId: string;
  deletedAt: string;
  deletedBy: string;
  revision: string;
};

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

  /** Roles by the space or page from which they reach down. */
  public getGroupRoles(): Record<string, import('@colanode/core').NodeRole> {
    return {
      ...this.workspace.pageRoles,
      ...Object.fromEntries(
        this.getActiveCollaborations().flatMap((row) =>
          row.group_role ? [[row.node_id, row.group_role]] : []
        )
      ),
    };
  }

  public getActiveCollaborations() {
    return Array.from(this.collaborations.values()).filter(
      (collaboration) => !collaboration.deleted_at
    );
  }

  public getCollaboration(nodeId: string) {
    return this.collaborations.get(nodeId);
  }

  /**
   * Removes what is left of roots whose access ended while this device could
   * not finish removing them. A finished removal leaves no row behind.
   */
  public async finishRevocations(): Promise<void> {
    for (const row of [...this.collaborations.values()]) {
      const deletedAt = row.deleted_at;
      // Access may have been given again in the meantime.
      if (!deletedAt || this.collaborations.get(row.node_id) !== row) continue;
      try {
        await this.removeRevokedRoot({
          nodeId: row.node_id,
          deletedAt,
          deletedBy: this.workspace.userId,
          revision: row.revision,
        });
      } catch (error) {
        debug(`Could not finish removing ${row.node_id}: ${error}`);
      }
    }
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

    if (upsertedCollaboration) {
      this.collaborations.set(collaboration.nodeId, upsertedCollaboration);
    } else {
      // The same revocation again: an earlier attempt stopped halfway.
      const stored = await this.workspace.database
        .selectFrom('collaborations')
        .select(['revision', 'deleted_at'])
        .where('node_id', '=', collaboration.nodeId)
        .executeTakeFirst();
      if (
        !stored?.deleted_at ||
        String(stored.revision) !== collaboration.revision
      )
        return;
    }

    if (collaboration.deletedAt) {
      await this.removeRevokedRoot({
        nodeId: collaboration.nodeId,
        deletedAt: collaboration.deletedAt,
        deletedBy: collaboration.deletedBy ?? collaboration.createdBy,
        revision: collaboration.revision,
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

  private async removeRevokedRoot(collaboration: RevokedRoot): Promise<void> {
    this.collaborations.delete(collaboration.nodeId);
    await this.workspace.synchronizer.revokeRoot(collaboration.nodeId);
    const revokedNodes = await this.workspace.database
      .selectFrom('nodes')
      .select('id')
      .where('root_id', '=', collaboration.nodeId)
      .execute();
    // Reuse ordinary node deletion so documents, indexes, local files, and
    // node-backed queries are invalidated as well as the sidebar rows.
    const tombstones = revokedNodes.map((node) => ({
      id: node.id,
      rootId: collaboration.nodeId,
      workspaceId: this.workspace.workspaceId,
      deletedBy: collaboration.deletedBy,
      deletedAt: collaboration.deletedAt,
      revision: collaboration.revision,
    }));
    // Together, as access given in the meantime waits for this to end.
    for (let index = 0; index < tombstones.length; ) {
      const batch = tombstones.slice(index, index + REMOVE_BATCH);
      const removed = await this.workspace.nodes.trySyncServerNodeDeleteBatch(
        batch,
        () => true
      );
      if (removed === 0)
        await this.workspace.nodes.syncServerNodeDelete(batch[0]!);
      index += removed || 1;
    }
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

    for (const table of ['record_results', 'result_progress'] as const)
      await this.workspace.database
        .deleteFrom(table)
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
  }
}
