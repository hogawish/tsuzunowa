import { sql } from 'kysely';

import {
  IdType,
  type NodeState,
  SynchronizerOutputMessage,
  SyncNodeUpdatesInput,
  SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { isInsideArchive } from '@colanode/server/lib/archive-filter';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { readStates } from '@colanode/server/lib/node-states';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';
import type { ConnectedUser } from '@colanode/server/types/users';

const logger = createLogger('node-update-synchronizer');

export const NODE_UPDATES_AT_ONCE = 100;

// What does not fit is asked for by the device.
const STATE_BYTES_AT_ONCE = 1024 * 1024;

type NodeUpdateRead = {
  items: SyncNodeUpdateData[];
  isHeld: boolean;
  states?: Promise<NodeState[]>;
};

/**
 * What the streams of one Space read in the same round. Streams share a read
 * only when they ask for exactly the same rows.
 */
export type NodeUpdateReads = Map<string, Promise<NodeUpdateRead>>;

export class NodeUpdatesSynchronizer extends BaseSynchronizer<SyncNodeUpdatesInput> {
  constructor(
    id: string,
    user: ConnectedUser,
    input: SyncNodeUpdatesInput,
    cursor: string,
    private readonly withStates = false
  ) {
    super(id, user, input, cursor);
  }

  /** With `reads`, a read that fails is told to the one who asked. */
  public async fetchData(
    reads?: NodeUpdateReads
  ): Promise<SynchronizerOutputMessage<SyncNodeUpdatesInput> | null> {
    const read = reads
      ? await this.readTogether(reads)
      : await this.fetchNodeUpdates();
    if (!read || read.items.length === 0) return null;
    return this.buildMessage(read.items, await read.states);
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
    const found = await read;
    this.isHeld = found.isHeld;
    return this.addStates(found);
  }

  /** Read after the updates, so that no state is older than they are. */
  private addStates(read: NodeUpdateRead): NodeUpdateRead {
    if (!this.withStates) return { ...read, states: undefined };
    if (read.items.length > 0) read.states ??= this.readItemStates(read.items);
    return read;
  }

  private async readItemStates(items: SyncNodeUpdateData[]) {
    const ids = [...new Set(items.map(({ nodeId }) => nodeId))];
    const found = await readStates(this.user.workspaceId, ids);
    const states = new Map(
      found.flatMap(({ rootId, state }) =>
        // Who may see this Space need not see the one a node was moved to.
        rootId === this.input.rootId ? [[state.id, state]] : []
      )
    );
    let left = STATE_BYTES_AT_ONCE;
    return ids.flatMap((id) => {
      const state = states.get(id);
      if (!state || state.state.length > left) return [];
      left -= state.state.length;
      return state;
    });
  }

  private async fetchNodeUpdates(): Promise<NodeUpdateRead | null> {
    if (this.status === 'fetching') {
      return null;
    }

    this.status = 'fetching';

    try {
      const items = await this.readItems();
      const read = this.addStates({ items, isHeld: this.isHeld });
      await read.states;
      return read;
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

    return null;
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
    items: SyncNodeUpdateData[],
    states?: NodeState[]
  ): SynchronizerOutputMessage<SyncNodeUpdatesInput> {
    return {
      type: 'synchronizer.output',
      userId: this.user.userId,
      id: this.id,
      items: items.map((item) => ({
        cursor: item.revision,
        data: item,
      })),
      ...(states && { states }),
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
