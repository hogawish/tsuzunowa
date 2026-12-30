import { sql } from 'kysely';

import type {
  StoredResults,
  SynchronizerOutputMessage,
  SyncRecordResultsData,
  SyncRecordResultsInput,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('record-results-synchronizer');

const BATCH_SIZE = 1000;

/**
 * Sends the results of a space to its members, who have its databases, and with
 * them the settings that the results come from.
 */
export class RecordResultsSynchronizer extends BaseSynchronizer<SyncRecordResultsInput> {
  public async fetchData(): Promise<SynchronizerOutputMessage<SyncRecordResultsInput> | null> {
    try {
      // Both come from one sequence. One server at a time writes for a space,
      // so nothing with a lower revision can follow.
      const { rows } = await sql<{
        revision: string;
        record_id: string | null;
        data: StoredResults | null;
        node_revision: string | null;
        tombstone_revision: string | null;
      }>`
        SELECT * FROM (
          (SELECT r.revision, r.record_id, r.data,
            NULL::bigint AS node_revision, NULL::bigint AS tombstone_revision
          FROM record_results r
          WHERE r.root_id = ${this.input.rootId}
            AND r.workspace_id = ${this.user.workspaceId}
            AND r.revision > ${this.cursor}
            AND ${chatPolicyAllowsNode(sql.ref('r.record_id'), sql.ref('r.workspace_id'))}
          ORDER BY r.revision LIMIT ${BATCH_SIZE})
          UNION ALL
          SELECT p.revision, NULL, NULL, p.node_revision, p.tombstone_revision
          FROM result_progress p
          WHERE p.root_id = ${this.input.rootId}
            AND p.workspace_id = ${this.user.workspaceId}
            AND p.revision > ${this.cursor}
        ) items ORDER BY revision LIMIT ${BATCH_SIZE}
      `.execute(database);
      if (rows.length === 0) return null;
      const { rootId } = this.input;
      return {
        type: 'synchronizer.output',
        userId: this.user.userId,
        id: this.id,
        items: rows.map((row) => ({
          cursor: String(row.revision),
          data: (row.record_id
            ? {
                type: 'result',
                recordId: row.record_id,
                rootId,
                data: row.data!,
              }
            : {
                type: 'progress',
                rootId,
                nodeRevision: String(row.node_revision),
                tombstoneRevision: String(row.tombstone_revision),
              }) satisfies SyncRecordResultsData,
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
        'Error fetching results for sync'
      );
      return null;
    }
  }

  public async fetchDataFromEvent(event: Event) {
    return this.acceptsEvent(event) ? this.fetchData() : null;
  }

  public acceptsEvent(event: Event) {
    return (
      event.type === 'record.results.updated' &&
      event.rootId === this.input.rootId
    );
  }
}
