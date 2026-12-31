import { sql } from 'kysely';

import {
  SynchronizerOutputMessage,
  SyncNodeReactionsInput,
  SyncNodeReactionData,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { SelectNodeReaction } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('node-reaction-synchronizer');

export class NodeReactionSynchronizer extends BaseSynchronizer<SyncNodeReactionsInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncNodeReactionsInput> | null> {
    const nodeReactions = await this.fetchNodeReactions();
    if (nodeReactions.length === 0) {
      return null;
    }

    return this.buildMessage(nodeReactions);
  }

  public async fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<SyncNodeReactionsInput> | null> {
    if (!this.acceptsEvent(event)) {
      return null;
    }

    const nodeReactions = await this.fetchNodeReactions();
    if (nodeReactions.length === 0) {
      return null;
    }

    return this.buildMessage(nodeReactions);
  }

  private async fetchNodeReactions() {
    if (this.status === 'fetching') {
      return [];
    }

    this.status = 'fetching';

    try {
      const position = await this.readPosition('node_reactions', this.input.rootId);
      const nodeReactions = await database
        .selectFrom('node_reactions')
        .selectAll()
        .where('root_id', '=', this.input.rootId)
        .where('workspace_id', '=', this.user.workspaceId)
        .where('revision', '>', this.cursor)
        .where('revision', '<=', position)
        .where(
          chatPolicyAllowsNode(
            sql.ref('node_reactions.node_id'),
            sql.ref('node_reactions.workspace_id')
          )
        )
        .orderBy('revision', 'asc')
        .limit(100)
        .execute();

      return nodeReactions;
    } catch (error) {
      logger.error(
        {
          err: error,
          userId: this.user.userId,
          workspaceId: this.user.workspaceId,
          inputType: this.input.type,
          ...('rootId' in this.input ? { rootId: this.input.rootId } : {}),
        },
        'Error fetching node reactions for sync'
      );
    } finally {
      this.status = 'pending';
    }

    return [];
  }

  private buildMessage(
    unsyncedNodeReactions: SelectNodeReaction[]
  ): SynchronizerOutputMessage<SyncNodeReactionsInput> {
    const items: SyncNodeReactionData[] = unsyncedNodeReactions.map(
      (nodeReaction) => ({
        nodeId: nodeReaction.node_id,
        collaboratorId: nodeReaction.collaborator_id,
        reaction: nodeReaction.reaction,
        rootId: nodeReaction.root_id,
        workspaceId: nodeReaction.workspace_id,
        createdAt: nodeReaction.created_at.toISOString(),
        deletedAt: nodeReaction.deleted_at?.toISOString() ?? null,
        revision: nodeReaction.revision.toString(),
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
    if (
      event.type === 'node.reaction.created' &&
      event.rootId === this.input.rootId
    ) {
      return true;
    }

    if (
      event.type === 'node.reaction.deleted' &&
      event.rootId === this.input.rootId
    ) {
      return true;
    }

    return false;
  }
}
