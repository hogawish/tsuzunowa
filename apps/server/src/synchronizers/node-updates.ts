import { sql } from 'kysely';

import {
  IdType,
  SynchronizerOutputMessage,
  SyncNodeUpdatesInput,
  SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { SelectNodeUpdate } from '@colanode/server/data/schema';
import { isInsideArchive } from '@colanode/server/lib/archive-filter';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('node-update-synchronizer');

export class NodeUpdatesSynchronizer extends BaseSynchronizer<SyncNodeUpdatesInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncNodeUpdatesInput> | null> {
    const nodeUpdates = await this.fetchNodeUpdates();
    if (nodeUpdates.length === 0) {
      return null;
    }

    return this.buildMessage(nodeUpdates);
  }

  public async fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<SyncNodeUpdatesInput> | null> {
    if (!this.acceptsEvent(event)) {
      return null;
    }

    const nodeUpdates = await this.fetchNodeUpdates();
    if (nodeUpdates.length === 0) {
      return null;
    }

    return this.buildMessage(nodeUpdates);
  }

  private async fetchNodeUpdates() {
    if (this.status === 'fetching') {
      return [];
    }

    this.status = 'fetching';

    const { filesAfter, archives } = this.input;
    try {
      const position = await this.readPosition('node_updates', this.input.rootId);
      const nodesUpdates = await database
        .selectFrom('node_updates')
        .leftJoin('documents', (join) =>
          join
            .onRef('documents.id', '=', 'node_updates.node_id')
            .onRef('documents.workspace_id', '=', 'node_updates.workspace_id')
        )
        .selectAll('node_updates')
        .select('documents.id as document_id')
        .where('node_updates.root_id', '=', this.input.rootId)
        .where('node_updates.workspace_id', '=', this.user.workspaceId)
        .where('node_updates.revision', '>', this.cursor)
        .where('node_updates.revision', '<=', position)
        .$if(filesAfter !== undefined, (query) =>
          query.where((eb) =>
            eb.or([
              eb(sql`right(node_updates.node_id, 2)`, '<>', IdType.File),
              eb('node_updates.revision', '>', filesAfter!),
            ])
          )
        )
        .$if(archives === true, (query) =>
          query.where((eb) =>
            eb.not(isInsideArchive(sql.ref('node_updates.node_id')))
          )
        )
        .where(
          chatPolicyAllowsNode(
            sql.ref('node_updates.node_id'),
            sql.ref('node_updates.workspace_id')
          )
        )
        .orderBy('node_updates.revision', 'asc')
        .limit(100)
        .execute();

      return nodesUpdates;
    } catch (error) {
      logger.error(
        {
          err: error,
          userId: this.user.userId,
          workspaceId: this.user.workspaceId,
          inputType: this.input.type,
          ...('rootId' in this.input ? { rootId: this.input.rootId } : {}),
        },
        'Error fetching node updates for sync'
      );
    } finally {
      this.status = 'pending';
    }

    return [];
  }

  private buildMessage(
    unsyncedNodeUpdates: (SelectNodeUpdate & { document_id: string | null })[]
  ): SynchronizerOutputMessage<SyncNodeUpdatesInput> {
    const items: SyncNodeUpdateData[] = unsyncedNodeUpdates.map(
      (nodeUpdate) => {
        return {
          id: nodeUpdate.id,
          nodeId: nodeUpdate.node_id,
          rootId: nodeUpdate.root_id,
          workspaceId: nodeUpdate.workspace_id,
          revision: nodeUpdate.revision.toString(),
          hasDocument: nodeUpdate.document_id !== null,
          data: encodeState(nodeUpdate.data),
          createdAt: nodeUpdate.created_at.toISOString(),
          createdBy: nodeUpdate.created_by,
          mergedUpdates: nodeUpdate.merged_updates,
        };
      }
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
    if (event.type === 'node.created' && event.rootId === this.input.rootId) {
      return true;
    }

    if (event.type === 'node.updated' && event.rootId === this.input.rootId) {
      return true;
    }

    return false;
  }
}
