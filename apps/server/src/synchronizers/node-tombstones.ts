import {
  SynchronizerOutputMessage,
  SyncNodeTombstonesInput,
  SyncNodeTombstoneData,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canSyncRoot } from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('node-tombstone-synchronizer');

type Tombstone = Awaited<
  ReturnType<NodeTombstoneSynchronizer['readNodeTombstones']>
>[number];

export class NodeTombstoneSynchronizer extends BaseSynchronizer<SyncNodeTombstonesInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncNodeTombstonesInput> | null> {
    const nodeTombstones = await this.fetchNodeTombstones();
    if (nodeTombstones.length === 0) {
      return null;
    }

    return this.buildMessage(nodeTombstones);
  }

  public async fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<SyncNodeTombstonesInput> | null> {
    if (!this.acceptsEvent(event)) {
      return null;
    }

    const nodeTombstones = await this.fetchNodeTombstones();
    if (nodeTombstones.length === 0) {
      return null;
    }

    return this.buildMessage(nodeTombstones);
  }

  private async fetchNodeTombstones() {
    if (this.status === 'fetching') {
      return [];
    }

    this.status = 'fetching';

    try {
      return await this.readNodeTombstones();
    } catch (error) {
      logger.error(
        {
          err: error,
          userId: this.user.userId,
          workspaceId: this.user.workspaceId,
          inputType: this.input.type,
          ...('rootId' in this.input ? { rootId: this.input.rootId } : {}),
        },
        'Error fetching node tombstones for sync'
      );
    } finally {
      this.status = 'pending';
    }

    return [];
  }

  public async readNodeTombstones() {
    const position = await this.readPosition('node_tombstones', this.input.rootId);
    const rows = await database
      .selectFrom('node_tombstones')
      .leftJoin('nodes', 'nodes.id', 'node_tombstones.id')
      .selectAll('node_tombstones')
      .select('nodes.root_id as current_root_id')
      .where('node_tombstones.root_id', '=', this.input.rootId)
      .where('node_tombstones.revision', '>', this.cursor)
      .where('node_tombstones.revision', '<=', position)
      .orderBy('node_tombstones.revision', 'asc')
      .limit(100)
      .execute();

    // A node that is still there has moved. Only those who may read the
    // Space it is in now are told so; for the others it is gone.
    const readable = new Set<string>();
    for (const rootId of new Set(rows.map((row) => row.current_root_id))) {
      if (
        rootId &&
        (await canSyncRoot(this.user.workspaceId, this.user.userId, rootId))
      )
        readable.add(rootId);
    }
    return rows.map(({ current_root_id: rootId, ...row }) => ({
      ...row,
      movedToRootId: rootId && readable.has(rootId) ? rootId : undefined,
    }));
  }

  private buildMessage(
    unsyncedNodeTombstones: Tombstone[]
  ): SynchronizerOutputMessage<SyncNodeTombstonesInput> {
    const items: SyncNodeTombstoneData[] = unsyncedNodeTombstones.map(
      (nodeTombstone) => ({
        // An earlier client would delete what this user can still read, and
        // may have received from the other Space already. It is given an id
        // that matches nothing, so that only its cursor goes on.
        id:
          nodeTombstone.movedToRootId && !this.input.moves
            ? ''
            : nodeTombstone.id,
        rootId: nodeTombstone.root_id,
        workspaceId: nodeTombstone.workspace_id,
        deletedAt: nodeTombstone.deleted_at.toISOString(),
        deletedBy: nodeTombstone.deleted_by,
        revision: nodeTombstone.revision.toString(),
        nodeRevision: nodeTombstone.node_revision,
        movedToRootId: nodeTombstone.movedToRootId,
      })
    );

    return {
      type: 'synchronizer.output',
      userId: this.user.userId,
      id: this.id,
      items: items.map((item) => ({
        cursor: item.revision,
        data: item,
      })),
    };
  }

  public acceptsEvent(event: Event) {
    if (event.type === 'node.deleted' && event.rootId === this.input.rootId) {
      return true;
    }

    if (
      event.type === 'node.moved' &&
      event.previousRootId === this.input.rootId
    ) {
      return true;
    }

    return false;
  }
}
