import type {
  SynchronizerOutputMessage,
  SyncNodeArchivesInput,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import type { Event } from '@colanode/server/types/events';

const logger = createLogger('node-archives-synchronizer');

/** Tells devices what has been archived in a Space, and what was restored. */
export class NodeArchivesSynchronizer extends BaseSynchronizer<SyncNodeArchivesInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncNodeArchivesInput> | null> {
    if (this.status === 'fetching') return null;
    this.status = 'fetching';
    try {
      const rows = await database
        .selectFrom('node_archives')
        .innerJoin('nodes', 'nodes.id', 'node_archives.node_id')
        .select([
          'node_archives.node_id',
          'node_archives.revision',
          'node_archives.archived_at',
          'node_archives.archived_by',
        ])
        .where('node_archives.workspace_id', '=', this.user.workspaceId)
        .where('nodes.root_id', '=', this.input.rootId)
        .where('node_archives.revision', '>', this.cursor)
        .orderBy('node_archives.revision', 'asc')
        .limit(100)
        .execute();
      if (rows.length === 0) return null;
      return {
        type: 'synchronizer.output',
        userId: this.user.userId,
        id: this.id,
        items: rows.map((row) => ({
          cursor: row.revision.toString(),
          data: {
            nodeId: row.node_id,
            rootId: this.input.rootId,
            revision: row.revision.toString(),
            archivedAt: row.archived_at?.toISOString() ?? null,
            archivedBy: row.archived_by,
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
          rootId: this.input.rootId,
        },
        'Error fetching archives for sync'
      );
      return null;
    } finally {
      this.status = 'pending';
    }
  }

  public async fetchDataFromEvent(event: Event) {
    return this.acceptsEvent(event) ? this.fetchData() : null;
  }

  public acceptsEvent(event: Event) {
    return event.type === 'node.archived' && event.rootId === this.input.rootId;
  }
}
