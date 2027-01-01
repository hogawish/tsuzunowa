import { sql, Transaction } from 'kysely';

import {
  SelectDocument,
  SelectDocumentState,
  SelectMutation,
  SelectNode,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import {
  mapDocument,
  mapDocumentState,
  mapNode,
} from '@colanode/client/lib/mappers';
import {
  WorkspaceMutations,
  WorkspaceService,
} from '@colanode/client/services/workspaces/workspace-service';
import { createDebugger } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

const BATCH_SIZE = 200;
const DELAY_MS = 500;
// A change that could not be settled this often is left alone. It stays in the
// updates, which every read applies, so what was written is still shown.
const FAILURES_LIMIT = 10;
const REVISION_KEY = 'library.revision';

const debug = createDebugger('desktop:service:library-authority');

export type Transact = Transaction<WorkspaceDatabaseSchema>;
type SettledDocument = {
  document: SelectDocument;
  state: SelectDocumentState;
  updateIds: string[];
};
type Settled = {
  nodes: SelectNode[];
  documents: SettledDocument[];
  mutationIds: Map<string, string[]>;
};

export const readLibraryRevision = async (
  database: WorkspaceService['database'] | Transact
): Promise<string> => {
  const row = await database
    .selectFrom('cursors')
    .select('value')
    .where('key', '=', REVISION_KEY)
    .executeTakeFirst();
  // The column gives back a number, whatever its type says.
  return String(row?.value ?? 0);
};

export const nextLibraryRevision = async (trx: Transact): Promise<string> => {
  const now = new Date().toISOString();
  const { value } = await trx
    .insertInto('cursors')
    .values({ key: REVISION_KEY, value: '1', created_at: now })
    .onConflict((conflict) =>
      conflict.column('key').doUpdateSet({
        value: sql<string>`cast(cast(cursors.value as integer) + 1 as text)`,
        updated_at: now,
      })
    )
    .returning('value')
    .executeTakeFirstOrThrow();
  return value;
};

/** Folds the waiting updates of a node into its state. */
export const settleNode = async (
  trx: Transact,
  nodeId: string
): Promise<SelectNode | null> => {
  const updates = await trx
    .selectFrom('node_updates')
    .select('data')
    .where('node_id', '=', nodeId)
    .orderBy('id', 'asc')
    .execute();
  if (updates.length === 0) return null;

  const held = await trx
    .selectFrom('node_states')
    .select('state')
    .where('id', '=', nodeId)
    .executeTakeFirst();
  const revision = await nextLibraryRevision(trx);
  const state = new YDoc([
    ...(held ? [held.state] : []),
    ...updates.map(({ data }) => data),
  ]).getState();

  // The local revision stays as it is: an edit that read this node before now
  // reads the same content after, and must not be turned away.
  const node = await trx
    .updateTable('nodes')
    .set({ server_revision: revision })
    .where('id', '=', nodeId)
    .returningAll()
    .executeTakeFirst();
  if (node) {
    await trx
      .insertInto('node_states')
      .values({ id: nodeId, state, revision })
      .onConflict((conflict) =>
        conflict.column('id').doUpdateSet({ state, revision })
      )
      .execute();
  }
  await trx.deleteFrom('node_updates').where('node_id', '=', nodeId).execute();
  return node ?? null;
};

/** Folds the waiting updates of a body into its state. */
export const settleDocument = async (
  trx: Transact,
  documentId: string
): Promise<SettledDocument | null> => {
  const updates = await trx
    .selectFrom('document_updates')
    .select(['id', 'data'])
    .where('document_id', '=', documentId)
    .orderBy('id', 'asc')
    .execute();
  if (updates.length === 0) return null;

  const held = await trx
    .selectFrom('document_states')
    .select('state')
    .where('id', '=', documentId)
    .executeTakeFirst();
  const revision = await nextLibraryRevision(trx);
  const merged = new YDoc([
    ...(held ? [held.state] : []),
    ...updates.map(({ data }) => data),
  ]).getState();

  // An edit reads the state first and the updates after it. If this runs in
  // between, the edit sees neither the old updates nor the new state. The
  // local revision makes that edit start over instead of dropping them.
  const document = await trx
    .updateTable('documents')
    .set({
      server_revision: revision,
      local_revision: sql<string>`local_revision + 1`,
    })
    .where('id', '=', documentId)
    .returningAll()
    .executeTakeFirst();
  const state = document
    ? await trx
        .insertInto('document_states')
        .values({ id: documentId, state: merged, revision })
        .onConflict((conflict) =>
          conflict.column('id').doUpdateSet({ state: merged, revision })
        )
        .returningAll()
        .executeTakeFirstOrThrow()
    : null;
  if (document) {
    await trx
      .updateTable('nodes')
      .set({ has_document: 1 })
      .where('id', '=', documentId)
      .execute();
  }
  await trx
    .deleteFrom('document_updates')
    .where('document_id', '=', documentId)
    .execute();
  return document && state
    ? { document, state, updateIds: updates.map(({ id }) => id) }
    : null;
};

/**
 * Makes the changes of a library final. A server does this for a shared
 * workspace: it numbers a change, merges it and answers. Here one process
 * writes the only copy, so there is nobody to ask and nothing to refuse. The
 * queue the services write to is the same, and what is left of it when the
 * app stops is settled the next time the library opens.
 */
export class LibraryAuthority implements WorkspaceMutations {
  // Local changes settle here. Server retry and withdrawal do not apply.
  readonly retryDelay = 1000;
  withdraw() {
    return false;
  }
  putBack() {}
  mayBeOnServer() {
    return false;
  }

  private readonly workspace: WorkspaceService;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<boolean> | undefined;
  private closed = false;

  constructor(workspace: WorkspaceService) {
    this.workspace = workspace;
  }

  public async scheduleSync(): Promise<void> {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sync();
    }, DELAY_MS);
  }

  public schedulePending(): Promise<void> {
    return this.scheduleSync();
  }

  /** Settles everything queued. False when some of it could not be. */
  public async sync(): Promise<boolean> {
    // One that is already running may have read the queue before the change
    // the caller has in mind, so it does not count.
    const previous = this.running;
    const current = (async () => {
      await previous;
      return this.settle();
    })();
    this.running = current;
    return current;
  }

  /** Settles what is left and stops. The library can be closed after it. */
  public async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.sync();
  }

  private async settle(): Promise<boolean> {
    let after = '';
    let complete = true;
    try {
      for (;;) {
        const batch = await this.workspace.database
          .selectFrom('mutations')
          .selectAll()
          .where('retries', '<', FAILURES_LIMIT)
          .where('id', '>', after)
          .orderBy('id', 'asc')
          .limit(BATCH_SIZE)
          .execute();
        if (batch.length === 0) return complete;
        after = batch[batch.length - 1]!.id;

        try {
          await this.settleBatch(batch);
        } catch (error) {
          debug(`Could not settle a batch: ${error}`);
          // One change must not hold up the ones around it.
          for (const mutation of batch) {
            if (!(await this.settleAlone(mutation))) complete = false;
          }
        }
      }
    } catch (error) {
      debug(`Could not read the queue: ${error}`);
      return false;
    }
  }

  private async settleAlone(mutation: SelectMutation): Promise<boolean> {
    try {
      await this.settleBatch([mutation]);
      return true;
    } catch (error) {
      debug(`Could not settle ${mutation.id}: ${error}`);
      await this.workspace.database
        .updateTable('mutations')
        .set((eb) => ({ retries: eb('retries', '+', 1) }))
        .where('id', '=', mutation.id)
        .execute();
      return false;
    }
  }

  private async settleBatch(batch: SelectMutation[]): Promise<void> {
    const nodeIds = new Set<string>();
    const mutationIds = new Map<string, string[]>();
    for (const { id, type, data } of batch) {
      const target = JSON.parse(data) as {
        nodeId?: string;
        documentId?: string;
      };
      if (type === 'node.create' || type === 'node.update') {
        nodeIds.add(target.nodeId!);
      } else if (type === 'document.update') {
        const documentId = target.documentId!;
        mutationIds.set(documentId, [
          ...(mutationIds.get(documentId) ?? []),
          id,
        ]);
      }
      // The rest, such as what was opened when, is complete as it was written.
    }

    const settled = await this.workspace.database
      .transaction()
      .execute(async (trx): Promise<Settled> => {
        const nodes: SelectNode[] = [];
        const documents: SettledDocument[] = [];
        for (const documentId of mutationIds.keys()) {
          const document = await settleDocument(trx, documentId);
          if (document) documents.push(document);
        }
        for (const nodeId of nodeIds) {
          const node = await settleNode(trx, nodeId);
          if (node) nodes.push(node);
        }
        await trx
          .deleteFrom('mutations')
          .where(
            'id',
            'in',
            batch.map(({ id }) => id)
          )
          .execute();
        return { nodes, documents, mutationIds };
      });
    this.publish(settled);
  }

  private publish({ nodes, documents, mutationIds }: Settled): void {
    const { workspaceId, userId, accountId } = this.workspace;
    const workspace = { workspaceId, userId, accountId };
    for (const node of nodes) {
      eventBus.publish({
        type: 'node.updated',
        workspace,
        node: mapNode(node),
      });
    }
    for (const { document, state, updateIds } of documents) {
      eventBus.publish({
        type: 'document.updated',
        workspace,
        document: mapDocument(document),
      });
      // The state comes first: a reader that has it needs the updates no more.
      eventBus.publish({
        type: 'document.state.updated',
        workspace,
        documentState: mapDocumentState(state),
      });
      for (const updateId of updateIds) {
        eventBus.publish({
          type: 'document.update.deleted',
          workspace,
          documentId: document.id,
          updateId,
        });
      }
    }
    if (mutationIds.size > 0) {
      eventBus.publish({
        type: 'document.outbox.changed',
        userId,
        documentIds: [...mutationIds.keys()],
        syncedMutationIds: [...mutationIds.values()].flat(),
      });
    }
  }
}
