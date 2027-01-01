// Modified in the Tsuzunowa fork.
import { HTTPError } from 'ky';
import { sql } from 'kysely';

import type { SelectNode } from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapMutation, mapNode } from '@colanode/client/lib/mappers';
import { listNodeEdits } from '@colanode/client/lib/node-edits';
import { readRetryAfter } from '@colanode/client/lib/retry-after';
import { syncMetrics } from '@colanode/client/lib/sync-metrics';
import {
  dropSentCopies,
  keepUndoneChange,
  readDocumentContent,
  showRefusedCopies,
} from '@colanode/client/lib/undone-changes';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { UndoneChange } from '@colanode/client/types/undone-changes';
import {
  createDebugger,
  Mutation,
  MutationStatus,
  SyncMutationsInput,
  SyncMutationsOutput,
} from '@colanode/core';

const READ_SIZE = 500;
// The server takes a limited number of requests a minute from one device, so
// thousands of changes must not become too many of them. It saves one change
// after the other, and has to be done before the request times out.
const BATCH_SIZE = 200;
// The server refuses a request over 10 MiB. A refused batch is sent again as
// it is, so one that is too large would hold up everything queued behind it.
const BATCH_BYTES = 8 * 1024 * 1024;
// A change that the server refused this often is not sent again.
const REFUSALS_LIMIT = 10;
const RETRY_DELAY = 5_000;
const LONGEST_RETRY_DELAY = 60_000;

type MutationBatchResult = 'more' | 'complete' | 'retry';

const debug = createDebugger('desktop:service:mutation');

export class MutationService {
  private readonly workspace: WorkspaceService;
  private readonly startedAt = new Date().toISOString();
  // What was sent and is still queued, and whether the server may have it.
  private readonly sentMutations = new Map<string, boolean>();
  // What is on its way, or was taken and is about to leave the queue.
  private readonly sending = new Set<string>();
  // What was taken back before it was sent. A sync may have read it already.
  private readonly withdrawn = new Set<string>();

  /** When to go on after a sync that did not send everything. */
  public retryDelay = RETRY_DELAY;

  constructor(workspaceService: WorkspaceService) {
    this.workspace = workspaceService;
  }

  public async scheduleSync(): Promise<void> {
    this.workspace.account.socket.wake('edit');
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

  /**
   * Keeps a queued change from being sent, for the caller to remove it from
   * the queue. False while it is on its way. One whose request failed can be
   * withdrawn, although the server may have taken it: `mayBeOnServer` tells.
   */
  public withdraw({ id }: Pick<Mutation, 'id'>): boolean {
    if (this.sending.has(id)) return false;
    this.withdrawn.add(id);
    return true;
  }

  /** For one that could not be removed after all, and is to be sent. */
  public putBack(mutationId: string): void {
    this.withdrawn.delete(mutationId);
    void this.scheduleSync();
  }

  public async schedulePending(): Promise<void> {
    if (await this.hasPending()) await this.scheduleSync();
  }

  private async hasPending(): Promise<boolean> {
    const pending = await this.workspace.database
      .selectFrom('mutations')
      .select('id')
      .where('retries', '<', REFUSALS_LIMIT)
      .limit(1)
      .executeTakeFirst();
    return !!pending;
  }

  public async sync(): Promise<boolean> {
    this.retryDelay = RETRY_DELAY;
    if (!this.workspace.account.token) return false;

    try {
      let batch = await this.sendMutations();
      while (batch === 'more') batch = await this.sendMutations();
      await this.revertInvalidMutations();
      if (batch !== 'complete') return false;
      // One can be left when a deletion was refused and the node is back.
      return (await listNodeEdits(this.workspace.database)).length === 0;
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

    const isUnsettled = !(await this.workspace.nodes.settleNodeEdits());
    // A server from before this app could not read a body that it changed.
    const { takesBodies } = this.workspace.account.server;
    const pendingMutations = await this.workspace.database
      .selectFrom('mutations')
      .selectAll()
      // Without this the refused ones would be sent for as long as the server
      // answers, and never be taken back.
      .where('retries', '<', REFUSALS_LIMIT)
      // One that still waits for the state of its node. Others go ahead.
      .where('type', '!=', 'node.edit')
      .$if(!takesBodies, (query) =>
        query.where('type', '!=', 'document.update')
      )
      .orderBy('id', 'asc')
      .limit(READ_SIZE)
      .execute();

    if (pendingMutations.length === 0) {
      if (!takesBodies && (await this.hasPending())) return 'retry';
      return isUnsettled ? 'retry' : 'complete';
    }

    const allMutations: Mutation[] = pendingMutations.map(mapMutation);
    const { validMutations, deletedMutationIds, superseded } =
      this.consolidateMutations(allMutations);

    const unsendable = await this.supersedeNodeEdits(
      validMutations,
      superseded
    );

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
        const batch = validMutations
          .splice(0, count)
          .filter(({ id }) => !this.withdrawn.has(id));
        if (batch.length === 0) continue;

        debug(
          `Sending batch ${currentBatch++} of ${batch.length} mutations for user ${this.workspace.userId}`
        );

        const body: SyncMutationsInput = {
          mutations: batch,
        };
        for (const { id } of batch) {
          this.sentMutations.set(id, true);
          this.sending.add(id);
        }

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
          // An error of the server's can come after it stored the change.
          this.sentMutations.set(
            result.id,
            result.status < MutationStatus.BAD_REQUEST ||
              result.status === MutationStatus.INTERNAL_SERVER_ERROR
          );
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

        const supersededIds = syncedMutationIds.flatMap(
          (id) => superseded.get(id) ?? []
        );
        if (supersededIds.length > 0) {
          await this.keepUnsendable(
            syncedMutationIds.flatMap((id) => unsendable.get(id) ?? [])
          );
          await this.deleteMutations(supersededIds, 'consolidated');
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
      if (error instanceof HTTPError && error.response.status === 429)
        this.retryDelay = Math.min(
          Math.max(
            readRetryAfter(error.response.headers) ?? RETRY_DELAY,
            1_000
          ),
          LONGEST_RETRY_DELAY
        );

      return 'retry';
    } finally {
      this.sending.clear();
    }

    return hasServerErrors ? 'retry' : 'more';
  }

  /**
   * Edits of a node that still wait for its state go when the server has taken
   * its deletion. Returns what is to be kept of them then, where the node can
   * be restored: it comes back without them.
   */
  private async supersedeNodeEdits(
    mutations: Mutation[],
    superseded: Map<string, string[]>
  ): Promise<Map<string, UndoneChange>> {
    const unsendable = new Map<string, UndoneChange>();
    const deletions = new Map(
      mutations.flatMap(({ id, type, data }) =>
        type === 'node.delete' ? [[data.nodeId, id] as const] : []
      )
    );
    if (deletions.size === 0) return unsendable;
    const edits = await listNodeEdits(this.workspace.database, [
      ...deletions.keys(),
    ]);
    for (const { id, nodeId } of edits) {
      const deletion = deletions.get(nodeId)!;
      superseded.set(deletion, [...(superseded.get(deletion) ?? []), id]);
      if (!this.workspace.account.server.keepsDeleted) continue;
      // Read now, as the server's own word of the deletion clears it away.
      const deleted = await this.workspace.database
        .selectFrom('tombstones')
        .select('data')
        .where('id', '=', nodeId)
        .executeTakeFirst();
      if (deleted)
        unsendable.set(deletion, {
          type: 'node.gone',
          node: mapNode(JSON.parse(deleted.data) as SelectNode),
          content: await readDocumentContent(this.workspace.database, nodeId),
        });
    }
    return unsendable;
  }

  private async keepUnsendable(changes: UndoneChange[]): Promise<void> {
    if (changes.length === 0) return;
    for (const change of changes)
      await keepUndoneChange(this.workspace.database, change);
    eventBus.publish({
      type: 'undone.changes.added',
      userId: this.workspace.userId,
    });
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
      await showRefusedCopies(
        this.workspace.database,
        new Set(
          invalidMutations
            .map(mapMutation)
            .filter(({ id }) => revertedIds.includes(id))
            .map(({ data }) =>
              'documentId' in data ? data.documentId : data.nodeId
            )
        )
      );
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
    // Not before, or what is still queued would look as if it was never sent.
    for (const id of mutationIds) this.sentMutations.delete(id);
    await dropSentCopies(this.workspace.database);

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
    const supersededMutationIds: Set<string> = new Set();
    // For each deletion of a node, everything queued for that node before it.
    const superseded: Map<string, string[]> = new Map();

    for (let i = mutations.length - 1; i >= 0; i--) {
      const mutation = mutations[i];
      if (!mutation) {
        continue;
      }

      if (deletedMutationIds.has(mutation.id)) {
        continue;
      }

      if (supersededMutationIds.has(mutation.id)) {
        continue;
      }

      // Where a node can be restored, what was written before its deletion is
      // sent as well, and comes back with it. So is a node that the server never
      // had: what was made in it could not go there without it.
      const { keepsDeleted } = this.workspace.account.server;
      if (mutation.type === 'node.delete' && !keepsDeleted) {
        const { nodeId } = mutation.data;
        const earlier = mutations
          .slice(0, i)
          .filter(({ data }) =>
            'documentId' in data
              ? data.documentId === nodeId
              : data.nodeId === nodeId
          );
        const create = earlier.find(({ type }) => type === 'node.create');

        if (create && !this.mayBeOnServer(create)) {
          deletedMutationIds.add(mutation.id);
          for (const { id } of earlier) deletedMutationIds.add(id);
        } else {
          // They are not sent, but stay queued until the server has taken the
          // deletion: if it refuses, the node comes back with its edits.
          for (const { id } of earlier) supersededMutationIds.add(id);
          superseded.set(
            mutation.id,
            earlier.map(({ id }) => id)
          );
          // Sent again, the creation tells the server what is being deleted.
          if (create) supersededMutationIds.delete(create.id);
        }
      } else if (mutation.type === 'node.reaction.delete') {
        const { nodeId, reaction } = mutation.data;
        const earlier = mutations
          .slice(0, i)
          .filter(
            ({ type, data }) =>
              (type === 'node.reaction.create' ||
                type === 'node.reaction.delete') &&
              data.nodeId === nodeId &&
              data.reaction === reaction
          );

        for (const { id } of earlier) deletedMutationIds.add(id);
        // When the first of them is a deletion, the server has the reaction.
        if (
          earlier[0]?.type === 'node.reaction.create' &&
          !earlier.some((previous) => this.mayBeOnServer(previous))
        ) {
          deletedMutationIds.add(mutation.id);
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
      superseded,
    };
  }

  /**
   * Whether the server may have taken a change that is still queued here. A
   * request can reach it and its answer get lost, and one from before the last
   * start may have been under way when that ended.
   */
  public mayBeOnServer(mutation: Pick<Mutation, 'id' | 'createdAt'>): boolean {
    return (
      this.sentMutations.get(mutation.id) ?? mutation.createdAt < this.startedAt
    );
  }
}
