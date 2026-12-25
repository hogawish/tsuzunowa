// Modified in the Tsuzunowa fork.
import { sql } from 'kysely';

import { eventBus } from '@colanode/client/lib/event-bus';
import { mapMutation } from '@colanode/client/lib/mappers';
import { syncMetrics } from '@colanode/client/lib/sync-metrics';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  createDebugger,
  Mutation,
  MutationStatus,
  SyncMutationsInput,
  SyncMutationsOutput,
} from '@colanode/core';

const READ_SIZE = 500;
const BATCH_SIZE = 50;
// The server refuses a request over 10 MiB. A refused batch is sent again as
// it is, so one that is too large would hold up everything queued behind it.
const BATCH_BYTES = 8 * 1024 * 1024;
// A change that the server refused this often is not sent again.
const REFUSALS_LIMIT = 10;

type MutationBatchResult = 'more' | 'complete' | 'retry';

const debug = createDebugger('desktop:service:mutation');

export class MutationService {
  private readonly workspace: WorkspaceService;

  constructor(workspaceService: WorkspaceService) {
    this.workspace = workspaceService;
  }

  public async scheduleSync(): Promise<void> {
    await this.workspace.account.app.jobs.addJob(
      {
        type: 'mutations.sync',
        userId: this.workspace.userId,
      },
      {
        deduplication: {
          key: `mutations.sync.${this.workspace.userId}`,
          replace: true,
        },
        delay: 500,
      }
    );
  }

  public async schedulePending(): Promise<void> {
    const pending = await this.workspace.database
      .selectFrom('mutations')
      .select('id')
      .limit(1)
      .executeTakeFirst();
    if (pending) await this.scheduleSync();
  }

  public async sync(): Promise<boolean> {
    if (!this.workspace.account.token) return false;

    try {
      let batch = await this.sendMutations();
      while (batch === 'more') batch = await this.sendMutations();
      await this.revertInvalidMutations();
      return batch === 'complete';
    } catch (error) {
      debug(`Error syncing mutations: ${error}`);
      return false;
    }
  }

  private async sendMutations(): Promise<MutationBatchResult> {
    if (
      !this.workspace.account.token ||
      !this.workspace.account.server.isAvailable
    ) {
      return 'retry';
    }

    const pendingMutations = await this.workspace.database
      .selectFrom('mutations')
      .selectAll()
      // Without this the refused ones would be sent for as long as the server
      // answers, and never be taken back.
      .where('retries', '<', REFUSALS_LIMIT)
      .orderBy('id', 'asc')
      .limit(READ_SIZE)
      .execute();

    if (pendingMutations.length === 0) {
      return 'complete';
    }

    const allMutations: Mutation[] = pendingMutations.map(mapMutation);
    const { validMutations, deletedMutationIds } =
      this.consolidateMutations(allMutations);

    if (deletedMutationIds.size > 0) {
      await this.deleteMutations(
        Array.from(deletedMutationIds),
        'consolidated'
      );
    }

    debug(
      `Sending ${pendingMutations.length} local pending mutations for user ${this.workspace.userId}`
    );

    let currentBatch = 1;
    let hasServerErrors = false;

    try {
      while (validMutations.length > 0) {
        let count = 0;
        let bytes = 0;
        while (count < Math.min(BATCH_SIZE, validMutations.length)) {
          const { data } = validMutations[count]!;
          bytes += 'data' in data ? data.data.length : 0;
          if (count > 0 && bytes > BATCH_BYTES) break;
          count++;
        }
        const batch = validMutations.splice(0, count);

        debug(
          `Sending batch ${currentBatch++} of ${batch.length} mutations for user ${this.workspace.userId}`
        );

        const body: SyncMutationsInput = {
          mutations: batch,
        };

        const response = await this.workspace.account.client
          .post(`v1/workspaces/${this.workspace.workspaceId}/mutations`, {
            ...syncMetrics?.httpOptions('mutations'),
            json: body,
          })
          .json<SyncMutationsOutput>()
          .catch((error: unknown) => {
            this.reportDocumentFailures(batch);
            throw error;
          });

        const syncedMutationIds: string[] = [];
        const unsyncedMutationIds: string[] = [];
        const failedIds = new Set<string>();

        for (const result of response.results) {
          if (
            result.status === MutationStatus.OK ||
            result.status === MutationStatus.CREATED
          ) {
            syncedMutationIds.push(result.id);
            continue;
          }
          failedIds.add(result.id);
          // The server could not take it now, which says nothing about whether
          // it would. It waits here, however long that lasts.
          if (result.status === MutationStatus.INTERNAL_SERVER_ERROR) {
            hasServerErrors = true;
          } else {
            unsyncedMutationIds.push(result.id);
          }
        }

        if (syncedMutationIds.length > 0) {
          await this.deleteMutations(syncedMutationIds, 'synced');
        }

        if (failedIds.size > 0) {
          this.reportDocumentFailures(
            batch.filter((mutation) => failedIds.has(mutation.id))
          );
        }
        if (unsyncedMutationIds.length > 0) {
          await this.markMutationsAsFailed(unsyncedMutationIds);
        }
      }
    } catch (error) {
      debug(
        `Failed to send local pending mutations for user ${this.workspace.userId}: ${error}`
      );

      return 'retry';
    }

    return hasServerErrors ? 'retry' : 'more';
  }

  private reportDocumentFailures(mutations: Mutation[]): void {
    const updates = mutations
      .filter((mutation) => mutation.type === 'document.update')
      .map((mutation) => ({
        documentId: mutation.data.documentId,
        mutationId: mutation.id,
      }));
    if (updates.length === 0) return;
    eventBus.publish({
      type: 'document.outbox.failed',
      userId: this.workspace.userId,
      updates,
    });
  }

  private async revertInvalidMutations(): Promise<void> {
    const invalidMutations = await this.workspace.database
      .selectFrom('mutations')
      .selectAll()
      .where('retries', '>=', REFUSALS_LIMIT)
      .orderBy('id', 'asc')
      .execute();

    if (invalidMutations.length === 0) {
      return;
    }

    debug(
      `Reverting ${invalidMutations.length} invalid mutations for user ${this.workspace.userId}`
    );

    const revertedIds: string[] = [];
    for (const mutationRow of invalidMutations) {
      const mutation = mapMutation(mutationRow);
      try {
        await this.revertMutation(mutation);
        revertedIds.push(mutation.id);
      } catch (error) {
        // It stays queued, and is taken back by a later sync. The others do
        // not have to wait for it.
        debug(`Could not revert mutation ${mutation.id}: ${error}`);
      }
    }

    if (revertedIds.length > 0) {
      await this.deleteMutations(revertedIds, 'invalid');
      eventBus.publish({
        type: 'undone.changes.added',
        userId: this.workspace.userId,
      });
    }
  }

  private async revertMutation(mutation: Mutation): Promise<void> {
    if (mutation.type === 'node.create') {
      await this.workspace.nodes.revertNodeCreate(mutation.data);
    } else if (mutation.type === 'node.update') {
      await this.workspace.nodes.revertNodeUpdate(mutation.data);
    } else if (mutation.type === 'node.delete') {
      await this.workspace.nodes.revertNodeDelete(mutation.data);
    } else if (mutation.type === 'node.reaction.create') {
      await this.workspace.nodeReactions.revertNodeReactionCreate(
        mutation.data
      );
    } else if (mutation.type === 'node.reaction.delete') {
      await this.workspace.nodeReactions.revertNodeReactionDelete(
        mutation.data
      );
    } else if (mutation.type === 'document.update') {
      await this.workspace.documents.revertDocumentUpdate(mutation.data);
    }
  }

  private async deleteMutations(
    mutationIds: string[],
    reason: 'synced' | 'consolidated' | 'invalid'
  ): Promise<void> {
    debug(
      `Deleting ${mutationIds.length} local mutations for user ${this.workspace.userId}. Reason: ${reason}`
    );

    const deleted = await this.workspace.database
      .deleteFrom('mutations')
      .where('id', 'in', mutationIds)
      .returning('id')
      .returning(
        sql<string | null>`case when type = 'document.update'
          then json_extract(data, '$.documentId') end`.as('documentId')
      )
      .execute();

    const documentIds = new Set<string>();
    const syncedMutationIds: string[] = [];
    for (const { documentId, id } of deleted) {
      if (!documentId) continue;
      documentIds.add(documentId);
      if (reason === 'synced') syncedMutationIds.push(id);
    }
    if (documentIds.size > 0) {
      eventBus.publish({
        type: 'document.outbox.changed',
        userId: this.workspace.userId,
        documentIds: [...documentIds],
        ...(syncedMutationIds.length > 0 && { syncedMutationIds }),
      });
    }
  }

  private async markMutationsAsFailed(mutationIds: string[]): Promise<void> {
    debug(
      `Marking ${mutationIds.length} local pending mutations as failed for user ${this.workspace.userId}`
    );

    await this.workspace.database
      .updateTable('mutations')
      .set((eb) => ({ retries: eb('retries', '+', 1) }))
      .where('id', 'in', mutationIds)
      .execute();
  }

  private consolidateMutations(mutations: Mutation[]) {
    const validMutations: Mutation[] = [];
    const deletedMutationIds: Set<string> = new Set();

    for (let i = mutations.length - 1; i >= 0; i--) {
      const mutation = mutations[i];
      if (!mutation) {
        continue;
      }

      if (deletedMutationIds.has(mutation.id)) {
        continue;
      }

      if (mutation.type === 'node.delete') {
        for (let j = i - 1; j >= 0; j--) {
          const previousMutation = mutations[j];
          if (!previousMutation) {
            continue;
          }

          if (
            previousMutation.type === 'node.create' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(mutation.id);
            deletedMutationIds.add(previousMutation.id);
          } else if (
            previousMutation.type === 'node.update' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(mutation.id);
            deletedMutationIds.add(previousMutation.id);
          } else if (
            previousMutation.type === 'node.delete' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(previousMutation.id);
          } else if (
            previousMutation.type === 'document.update' &&
            previousMutation.data.documentId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(previousMutation.id);
          } else if (
            previousMutation.type === 'node.interaction.seen' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(previousMutation.id);
          } else if (
            previousMutation.type === 'node.interaction.opened' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(previousMutation.id);
          } else if (
            previousMutation.type === 'node.reaction.create' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(previousMutation.id);
          } else if (
            previousMutation.type === 'node.reaction.delete' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(previousMutation.id);
          }
        }
      } else if (mutation.type === 'node.reaction.delete') {
        for (let j = i - 1; j >= 0; j--) {
          const previousMutation = mutations[j];
          if (!previousMutation) {
            continue;
          }

          if (
            previousMutation.type === 'node.reaction.create' &&
            previousMutation.data.nodeId === mutation.data.nodeId &&
            previousMutation.data.reaction === mutation.data.reaction
          ) {
            deletedMutationIds.add(mutation.id);
            deletedMutationIds.add(previousMutation.id);
          } else if (
            previousMutation.type === 'node.reaction.delete' &&
            previousMutation.data.nodeId === mutation.data.nodeId &&
            previousMutation.data.reaction === mutation.data.reaction
          ) {
            deletedMutationIds.add(previousMutation.id);
          }
        }
      } else if (mutation.type === 'node.interaction.seen') {
        for (let j = i - 1; j >= 0; j--) {
          const previousMutation = mutations[j];
          if (!previousMutation) {
            continue;
          }

          if (
            previousMutation.type === 'node.interaction.seen' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(previousMutation.id);
          }
        }
      } else if (mutation.type === 'node.interaction.opened') {
        for (let j = i - 1; j >= 0; j--) {
          const previousMutation = mutations[j];
          if (!previousMutation) {
            continue;
          }

          if (
            previousMutation.type === 'node.interaction.opened' &&
            previousMutation.data.nodeId === mutation.data.nodeId
          ) {
            deletedMutationIds.add(previousMutation.id);
          }
        }
      }

      if (!deletedMutationIds.has(mutation.id)) {
        validMutations.push(mutation);
      }
    }

    return {
      validMutations: validMutations.reverse(),
      deletedMutationIds,
    };
  }
}
