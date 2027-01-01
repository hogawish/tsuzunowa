import { sql } from 'kysely';

import {
  SynchronizerOutputMessage,
  SyncNodeInteractionsInput,
  SyncNodeInteractionData,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { SelectNodeInteraction } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('node-interaction-synchronizer');

export class NodeInteractionSynchronizer extends BaseSynchronizer<SyncNodeInteractionsInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncNodeInteractionsInput> | null> {
    const nodeInteractions = await this.fetchNodeInteractions();
    if (nodeInteractions.length === 0) {
      return null;
    }

    return this.buildMessage(nodeInteractions);
  }

  public async fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<SyncNodeInteractionsInput> | null> {
    if (!this.acceptsEvent(event)) {
      return null;
    }

    const nodeInteractions = await this.fetchNodeInteractions();
    if (nodeInteractions.length === 0) {
      return null;
    }

    return this.buildMessage(nodeInteractions);
  }

  private async fetchNodeInteractions() {
    if (this.status === 'fetching') {
      return [];
    }

    this.status = 'fetching';

    try {
      const position = await this.readPosition(
        'node_interactions',
        this.input.rootId
      );
      const nodeInteractions = await database
        .selectFrom('node_interactions')
        .selectAll()
        .where('root_id', '=', this.input.rootId)
        .where('workspace_id', '=', this.user.workspaceId)
        .where('collaborator_id', '=', this.user.userId)
        .where('revision', '>', this.cursor)
        .where('revision', '<=', position)
        .where(
          chatPolicyAllowsNode(
            sql.ref('node_interactions.node_id'),
            sql.ref('node_interactions.workspace_id')
          )
        )
        .orderBy('revision', 'asc')
        .limit(100)
        .execute();

      return nodeInteractions;
    } catch (error) {
      logger.error(
        {
          err: error,
          userId: this.user.userId,
          workspaceId: this.user.workspaceId,
          inputType: this.input.type,
          ...('rootId' in this.input ? { rootId: this.input.rootId } : {}),
        },
        'Error fetching node interactions for sync'
      );
    } finally {
      this.status = 'pending';
    }

    return [];
  }

  private buildMessage(
    unsyncedNodeInteractions: SelectNodeInteraction[]
  ): SynchronizerOutputMessage<SyncNodeInteractionsInput> {
    const items: SyncNodeInteractionData[] = unsyncedNodeInteractions.map(
      (nodeInteraction) => ({
        nodeId: nodeInteraction.node_id,
        collaboratorId: nodeInteraction.collaborator_id,
        firstSeenAt: nodeInteraction.first_seen_at?.toISOString() ?? null,
        lastSeenAt: nodeInteraction.last_seen_at?.toISOString() ?? null,
        firstOpenedAt: nodeInteraction.first_opened_at?.toISOString() ?? null,
        lastOpenedAt: nodeInteraction.last_opened_at?.toISOString() ?? null,
        rootId: nodeInteraction.root_id,
        workspaceId: nodeInteraction.workspace_id,
        revision: nodeInteraction.revision.toString(),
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
      event.type === 'node.interaction.updated' &&
      event.rootId === this.input.rootId &&
      event.workspaceId === this.user.workspaceId &&
      event.collaboratorId === this.user.userId
    ) {
      return true;
    }

    return false;
  }
}
