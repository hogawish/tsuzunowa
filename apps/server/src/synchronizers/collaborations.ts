import { sql } from 'kysely';

import {
  SynchronizerOutputMessage,
  SyncCollaborationsInput,
  SyncCollaborationData,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { SelectCollaboration } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('collaboration-synchronizer');

export class CollaborationSynchronizer extends BaseSynchronizer<SyncCollaborationsInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncCollaborationsInput> | null> {
    const collaborations = await this.fetchCollaborations();
    if (collaborations.length === 0) {
      return null;
    }

    return this.buildMessage(collaborations);
  }

  public async fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<SyncCollaborationsInput> | null> {
    if (!this.acceptsEvent(event)) {
      return null;
    }

    const collaborations = await this.fetchCollaborations();
    if (collaborations.length === 0) {
      return null;
    }

    return this.buildMessage(collaborations);
  }

  private async fetchCollaborations() {
    if (this.status === 'fetching') {
      return [];
    }

    this.status = 'fetching';
    try {
      const position = await this.readPosition('collaborations', this.user.workspaceId);
      const collaborations = await database
        .selectFrom('collaborations')
        .selectAll()
        .where('collaborator_id', '=', this.user.userId)
        .where('workspace_id', '=', this.user.workspaceId)
        .where('revision', '>', this.cursor)
        .where('revision', '<=', position)
        .where(
          chatPolicyAllowsNode(
            sql.ref('collaborations.node_id'),
            sql.ref('collaborations.workspace_id')
          )
        )
        .orderBy('revision', 'asc')
        .limit(100)
        .execute();

      return collaborations;
    } catch (error) {
      logger.error(
        {
          err: error,
          userId: this.user.userId,
          workspaceId: this.user.workspaceId,
          inputType: this.input.type,
          ...('rootId' in this.input ? { rootId: this.input.rootId } : {}),
        },
        'Error fetching collaborations for sync'
      );
    } finally {
      this.status = 'pending';
    }

    return [];
  }

  private buildMessage(
    unsyncedCollaborations: SelectCollaboration[]
  ): SynchronizerOutputMessage<SyncCollaborationsInput> {
    const items: SyncCollaborationData[] = unsyncedCollaborations.map(
      (collaboration) => ({
        nodeId: collaboration.node_id,
        workspaceId: collaboration.workspace_id,
        collaboratorId: collaboration.collaborator_id,
        role: collaboration.role,
        groupRole: collaboration.group_role,
        createdBy: collaboration.created_by,
        updatedBy: collaboration.updated_by,
        createdAt: collaboration.created_at.toISOString(),
        updatedAt: collaboration.updated_at?.toISOString() ?? null,
        deletedAt: collaboration.deleted_at?.toISOString() ?? null,
        deletedBy: collaboration.deleted_by ?? null,
        revision: collaboration.revision.toString(),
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
      event.type === 'collaboration.created' &&
      event.workspaceId === this.user.workspaceId &&
      event.collaboratorId === this.user.userId
    ) {
      return true;
    }

    if (
      event.type === 'collaboration.updated' &&
      event.workspaceId === this.user.workspaceId &&
      event.collaboratorId === this.user.userId
    ) {
      return true;
    }

    return false;
  }
}
