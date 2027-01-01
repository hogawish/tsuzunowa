import { sql } from 'kysely';

import {
  IdType,
  SynchronizerOutputMessage,
  SyncNodeUpdatesInput,
  SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { isInsideArchive } from '@colanode/server/lib/archive-filter';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('node-update-synchronizer');

export const NODE_UPDATES_AT_ONCE = 100;

type NodeUpdateRead = { items: SyncNodeUpdateData[]; isHeld: boolean };

/**
 * What the streams of one Space read in the same round. Streams share a read
 * only when they ask for exactly the same rows.
 */
export type NodeUpdateReads = Map<string, Promise<NodeUpdateRead>>;

export class NodeUpdatesSynchronizer extends BaseSynchronizer<SyncNodeUpdatesInput> {
  /** With `reads`, a read that fails is told to the one who asked. */
  public async fetchData(
    reads?: NodeUpdateReads
  ): Promise<SynchronizerOutputMessage<SyncNodeUpdatesInput> | null> {
    const items = reads
      ? await this.readTogether(reads)
      : await this.fetchNodeUpdates();
    return items.length === 0 ? null : this.buildMessage(items);
  }

  public async fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<SyncNodeUpdatesInput> | null> {
    return this.acceptsEvent(event) ? this.fetchData() : null;
  }

  /** The files that this stream leaves out, if any are still ahead of it. */
  private get filesAfter() {
    const { filesAfter } = this.input;
    return filesAfter !== undefined && BigInt(filesAfter) > BigInt(this.cursor)
      ? filesAfter
      : undefined;
  }

  private async readTogether(reads: NodeUpdateReads) {
    const key = JSON.stringify([
      this.user.workspaceId,
      this.input.rootId,
      this.cursor,
      this.filesAfter ?? null,
      this.input.archives === true,
    ]);
    let read = reads.get(key);
    if (!read) {
      read = this.readItems().then((items) => ({ items, isHeld: this.isHeld }));
      reads.set(key, read);
    }
    const { items, isHeld } = await read;
    this.isHeld = isHeld;
    return items;
  }

  private async fetchNodeUpdates() {
    if (this.status === 'fetching') {
      return [];
    }

    this.status = 'fetching';

    try {
      return await this.readItems();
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

  private async readItems(): Promise<SyncNodeUpdateData[]> {
    const { filesAfter } = this;
    const position = await this.readPosition('node_updates', this.input.rootId);
    const nodeUpdates = await database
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
      .$if(this.input.archives === true, (query) =>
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
      .limit(NODE_UPDATES_AT_ONCE)
      .execute();

    return nodeUpdates.map((nodeUpdate) => ({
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
    }));
  }

  private buildMessage(
    items: SyncNodeUpdateData[]
  ): SynchronizerOutputMessage<SyncNodeUpdatesInput> {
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
