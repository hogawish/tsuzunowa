import { sql } from 'kysely';

import {
  getIdType,
  IdType,
  SyncRecordActivityInput,
  SynchronizerOutputMessage,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('record-activity-synchronizer');

export class RecordActivitySynchronizer extends BaseSynchronizer<SyncRecordActivityInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncRecordActivityInput> | null> {
    try {
      const position = await this.readPosition('document_updates', this.input.rootId);
      const updates = await database
        .selectFrom('document_updates as update')
        .innerJoin('nodes as node', 'node.id', 'update.document_id')
        .innerJoin('documents as document', 'document.id', 'node.id')
        .select([
          'update.revision as cursor',
          'node.id',
          'document.revision',
          'document.created_at',
          'document.created_by',
          'document.updated_at',
          'document.updated_by',
        ])
        .where('update.root_id', '=', this.input.rootId)
        .where('update.workspace_id', '=', this.user.workspaceId)
        .where('update.revision', '>', this.cursor)
        .where('update.revision', '<=', position)
        .where('node.root_id', '=', this.input.rootId)
        .where('node.workspace_id', '=', this.user.workspaceId)
        .where('document.workspace_id', '=', this.user.workspaceId)
        .where('node.type', '=', 'record')
        .where(chatPolicyAllowsNode(sql.ref('node.id'), this.user.workspaceId))
        .orderBy('update.revision', 'asc')
        .limit(100)
        .execute();
      if (!updates.length) return null;
      return {
        type: 'synchronizer.output',
        id: this.id,
        userId: this.user.userId,
        items: updates.map((update) => ({
          cursor: update.cursor.toString(),
          data: {
            nodeId: update.id,
            revision: update.revision.toString(),
            updatedAt: (update.updated_at ?? update.created_at).toISOString(),
            updatedBy: update.updated_by ?? update.created_by,
          },
        })),
      };
    } catch (error) {
      logger.error(
        {
          err: error,
          userId: this.user.userId,
          workspaceId: this.user.workspaceId,
          inputType: this.input.type,
          ...('rootId' in this.input ? { rootId: this.input.rootId } : {}),
        },
        'Error fetching record activity for sync'
      );
      return null;
    }
  }

  public async fetchDataFromEvent(event: Event) {
    return this.acceptsEvent(event) ? this.fetchData() : null;
  }

  public acceptsEvent(event: Event) {
    return (
      event.type === 'document.update.created' &&
      event.rootId === this.input.rootId &&
      getIdType(event.documentId) === IdType.Record
    );
  }
}
