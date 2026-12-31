// Modified in the Tsuzunowa fork.
import { sql, type Transaction } from 'kysely';

import {
  CreateNodeReference,
  SelectDocument,
  SelectDocumentUpdate,
  SelectNodeReference,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import {
  mapDocument,
  mapDocumentState,
  mapDocumentUpdate,
  mapNode,
  mapNodeReference,
} from '@colanode/client/lib/mappers';
import {
  applyMentionUpdates,
  checkMentionChanges,
} from '@colanode/client/lib/mentions';
import { keepUndoneChange } from '@colanode/client/lib/undone-changes';
import { fetchNodeTree } from '@colanode/client/lib/utils';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  CanUpdateDocumentContext,
  createDebugger,
  DocumentContent,
  extractBlocksMentions,
  generateId,
  getNodeModel,
  IdType,
  NodeModel,
  SyncDocumentUpdateData,
  UpdateDocumentMutationData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const UPDATE_RETRIES_LIMIT = 10;

const debug = createDebugger('desktop:service:document');

export type CreatedDocument = {
  createdDocument: SelectDocument;
  createdUpdate: SelectDocumentUpdate;
  createdNodeReferences: SelectNodeReference[];
};

export class DocumentService {
  private readonly workspace: WorkspaceService;

  /**
   * Bodies with an edit that this device is storing, or failed to store and
   * will be handed again. It can only be read on top of the body it was made
   * in, so that body has to stay.
   */
  public readonly unstoredEdits = new Set<string>();

  constructor(workspaceService: WorkspaceService) {
    this.workspace = workspaceService;
  }

  /**
   * Stores an edit on this device, or throws a `MutationError`. A window that is
   * still open from before the app was updated sends no `form`.
   */
  public async updateDocument(
    id: string,
    update: Uint8Array,
    form?: number
  ): Promise<void> {
    this.unstoredEdits.add(id);
    try {
      await this.storeUpdate(id, update, form);
      this.unstoredEdits.delete(id);
    } catch (error) {
      // These are not tried again.
      if (
        error instanceof MutationError &&
        error.code !== MutationErrorCode.DocumentUpdateFailed
      )
        this.unstoredEdits.delete(id);
      throw error;
    }
  }

  private async storeUpdate(
    id: string,
    update: Uint8Array,
    form?: number
  ): Promise<void> {
    const tree = await fetchNodeTree(this.workspace.database, id);
    if (!tree) {
      throw new MutationError(
        MutationErrorCode.NodeNotFound,
        'This page was deleted, or you no longer have access to it.'
      );
    }

    const node = tree[tree.length - 1];
    if (!node) {
      throw new MutationError(
        MutationErrorCode.NodeNotFound,
        'This page was deleted, or you no longer have access to it.'
      );
    }

    const model = getNodeModel(node.type);
    if (!model.documentSchema) {
      throw new Error('Node does not have a document schema');
    }

    const context: CanUpdateDocumentContext = {
      user: {
        id: this.workspace.userId,
        role: this.workspace.role,
        groupRoles: this.workspace.collaborations.getGroupRoles(),
        accountId: this.workspace.accountId,
        workspaceId: this.workspace.workspaceId,
      },
      node: node,
      tree: tree,
    };

    if (!model.canUpdateDocument(context)) {
      throw new MutationError(
        MutationErrorCode.DocumentUpdateForbidden,
        'You do not have permission to edit this page.'
      );
    }

    for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
      try {
        const document = await this.workspace.database
          .selectFrom('documents')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirst();

        if (document) {
          const result = await this.tryUpdateDocument(
            model,
            document,
            update,
            form
          );
          if (result) {
            return;
          }
        } else {
          const result = await this.tryCreateDocument(model, id, update, form);
          if (result) {
            return;
          }
        }
      } catch (error) {
        debug(`Failed to update document ${node.id}: ${error}`);
        // The same edit would be just as invalid the next time.
        if (error instanceof MutationError) throw error;
      }
    }

    throw new MutationError(
      MutationErrorCode.DocumentUpdateFailed,
      'The text could not be saved on this device.'
    );
  }

  private async tryCreateDocument(
    model: NodeModel,
    id: string,
    update: Uint8Array,
    form?: number
  ): Promise<boolean> {
    const documentUpdates = await this.workspace.database
      .selectFrom('document_updates')
      .selectAll()
      .where('document_id', '=', id)
      .orderBy('id', 'asc')
      .execute();

    const ydoc = new YDoc(null, id);
    for (const update of documentUpdates) {
      ydoc.applyUpdate(update.data);
    }

    const applied = ydoc.applyEdit(update, form);

    const content = ydoc.getObject<DocumentContent>();
    if (
      applied !== 'applied' ||
      !model.documentSchema?.safeParse(content).success
    ) {
      throw new MutationError(
        MutationErrorCode.DocumentInvalid,
        'This text could not be saved, because part of it is not valid.'
      );
    }

    const created = await this.workspace.database
      .transaction()
      .execute((trx) =>
        this.writeNewDocument(trx, id, content, update, undefined, form)
      );

    this.publishDocumentCreated(created);
    this.workspace.mutations.scheduleSync();
    return true;
  }

  /** Writes the first body of a node and queues it for the server. */
  public async writeNewDocument(
    trx: Transaction<WorkspaceDatabaseSchema>,
    id: string,
    content: DocumentContent,
    update: Uint8Array,
    mutationId = generateId(IdType.Mutation),
    form?: number
  ): Promise<CreatedDocument> {
    const updateId = generateId(IdType.Update);
    const updatedAt = new Date().toISOString();
    const nodeReferencesToCreate: CreateNodeReference[] = extractBlocksMentions(
      id,
      content.blocks
    ).map((mention) => ({
      node_id: id,
      reference_id: mention.target,
      inner_id: mention.id,
      type: 'mention',
      created_at: updatedAt,
      created_by: this.workspace.userId,
    }));

    const createdDocument = await trx
      .insertInto('documents')
      .returningAll()
      .values({
        id: id,
        content: JSON.stringify(content),
        local_revision: '0',
        server_revision: '0',
        created_at: updatedAt,
        created_by: this.workspace.userId,
      })
      .onConflict((cb) => cb.doNothing())
      .executeTakeFirst();

    if (!createdDocument) {
      throw new Error('Failed to create document');
    }

    const createdUpdate = await trx
      .insertInto('document_updates')
      .returningAll()
      .values({
        id: updateId,
        document_id: id,
        data: update,
        created_at: updatedAt,
      })
      .executeTakeFirstOrThrow();

    const mutationData: UpdateDocumentMutationData = {
      documentId: id,
      updateId: updateId,
      data: encodeState(update),
      createdAt: updatedAt,
      form,
    };

    await trx
      .insertInto('mutations')
      .values({
        id: mutationId,
        type: 'document.update',
        data: JSON.stringify(mutationData),
        created_at: updatedAt,
        retries: 0,
      })
      .execute();

    const createdNodeReferences =
      nodeReferencesToCreate.length > 0
        ? await trx
            .insertInto('node_references')
            .returningAll()
            .values(nodeReferencesToCreate)
            .execute()
        : [];

    return { createdDocument, createdUpdate, createdNodeReferences };
  }

  public publishDocumentCreated({
    createdDocument,
    createdUpdate,
    createdNodeReferences,
  }: CreatedDocument): void {
    const workspace = {
      workspaceId: this.workspace.workspaceId,
      userId: this.workspace.userId,
      accountId: this.workspace.accountId,
    };

    eventBus.publish({
      type: 'document.updated',
      workspace,
      document: mapDocument(createdDocument),
    });

    eventBus.publish({
      type: 'document.update.created',
      workspace,
      documentUpdate: mapDocumentUpdate(createdUpdate),
    });

    for (const createdNodeReference of createdNodeReferences) {
      eventBus.publish({
        type: 'node.reference.created',
        workspace,
        nodeReference: mapNodeReference(createdNodeReference),
      });
    }

    eventBus.publish({
      type: 'document.outbox.changed',
      userId: this.workspace.userId,
      documentIds: [createdDocument.id],
    });
  }

  private async tryUpdateDocument(
    model: NodeModel,
    document: SelectDocument,
    update: Uint8Array,
    form?: number
  ): Promise<boolean> {
    const documentState = await this.workspace.database
      .selectFrom('document_states')
      .selectAll()
      .where('id', '=', document.id)
      .executeTakeFirst();

    const documentUpdates = await this.workspace.database
      .selectFrom('document_updates')
      .selectAll()
      .where('document_id', '=', document.id)
      .orderBy('id', 'asc')
      .execute();

    const ydoc = new YDoc(documentState?.state, document.id);
    for (const update of documentUpdates) {
      ydoc.applyUpdate(update.data);
    }

    const beforeContent = ydoc.getObject<DocumentContent>();
    const applied = ydoc.applyEdit(update, form);

    const afterContent = ydoc.getObject<DocumentContent>();
    if (
      applied !== 'applied' ||
      !model.documentSchema?.safeParse(afterContent).success
    ) {
      throw new MutationError(
        MutationErrorCode.DocumentInvalid,
        'This text could not be saved, because part of it is not valid.'
      );
    }

    const localRevision = BigInt(document.local_revision) + 1n;
    const serverRevision = document.server_revision;
    const updateId = generateId(IdType.Update);
    const updatedAt = new Date().toISOString();

    const beforeMentions =
      extractBlocksMentions(document.id, beforeContent.blocks) ?? [];
    const afterMentions =
      extractBlocksMentions(document.id, afterContent.blocks) ?? [];
    const mentionChanges = checkMentionChanges(beforeMentions, afterMentions);

    const {
      updatedDocument,
      createdUpdate,
      createdMutation,
      createdNodeReferences,
      deletedNodeReferences,
    } = await this.workspace.database.transaction().execute(async (trx) => {
      const updatedDocument = await trx
        .updateTable('documents')
        .returningAll()
        .set({
          content: JSON.stringify(afterContent),
          local_revision: localRevision.toString(),
          server_revision: serverRevision,
          updated_at: updatedAt,
          updated_by: this.workspace.userId,
        })
        .where('id', '=', document.id)
        .where('local_revision', '=', document.local_revision)
        .executeTakeFirst();

      if (!updatedDocument) {
        throw new Error('Failed to update document');
      }

      const createdUpdate = await trx
        .insertInto('document_updates')
        .returningAll()
        .values({
          id: updateId,
          document_id: document.id,
          data: update,
          created_at: updatedAt,
        })
        .executeTakeFirst();

      if (!createdUpdate) {
        throw new Error('Failed to create update');
      }

      const mutationData: UpdateDocumentMutationData = {
        documentId: document.id,
        updateId: updateId,
        data: encodeState(update),
        createdAt: updatedAt,
        form,
      };

      const createdMutation = await trx
        .insertInto('mutations')
        .returningAll()
        .values({
          id: generateId(IdType.Mutation),
          type: 'document.update',
          data: JSON.stringify(mutationData),
          created_at: updatedAt,
          retries: 0,
        })
        .executeTakeFirst();

      if (!createdMutation) {
        throw new Error('Failed to create mutation');
      }

      const { createdNodeReferences, deletedNodeReferences } =
        await applyMentionUpdates(
          trx,
          document.id,
          this.workspace.userId,
          updatedAt,
          mentionChanges
        );

      return {
        updatedDocument,
        createdMutation,
        createdUpdate,
        createdNodeReferences,
        deletedNodeReferences,
      };
    });

    if (updatedDocument) {
      eventBus.publish({
        type: 'document.updated',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        document: mapDocument(updatedDocument),
      });
    }

    if (createdUpdate) {
      eventBus.publish({
        type: 'document.update.created',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        documentUpdate: mapDocumentUpdate(createdUpdate),
      });
    }

    for (const createdNodeReference of createdNodeReferences) {
      eventBus.publish({
        type: 'node.reference.created',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeReference: mapNodeReference(createdNodeReference),
      });
    }

    for (const deletedNodeReference of deletedNodeReferences) {
      eventBus.publish({
        type: 'node.reference.deleted',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeReference: mapNodeReference(deletedNodeReference),
      });
    }

    if (createdMutation) {
      eventBus.publish({
        type: 'document.outbox.changed',
        userId: this.workspace.userId,
        documentIds: [document.id],
      });
      this.workspace.mutations.scheduleSync();
    }

    return true;
  }

  /**
   * Takes an edit out of a body, and with it the edits made after it that are
   * still waiting. Those build on it: the server would accept them and show
   * nothing of them. What the body said is kept.
   */
  public async revertDocumentUpdate(data: UpdateDocumentMutationData) {
    for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
      try {
        const result = await this.tryRevertDocumentUpdate(data);
        if (result) {
          return;
        }
      } catch (error) {
        debug(`Failed to revert document update ${data.documentId}: ${error}`);
      }
    }

    throw new Error(`Could not revert an edit of ${data.documentId}`);
  }

  private async tryRevertDocumentUpdate(
    data: UpdateDocumentMutationData
  ): Promise<boolean> {
    const node = await this.workspace.database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', data.documentId)
      .executeTakeFirst();

    const document = await this.workspace.database
      .selectFrom('documents')
      .selectAll()
      .where('id', '=', data.documentId)
      .executeTakeFirst();

    const documentUpdates = await this.workspace.database
      .selectFrom('document_updates')
      .selectAll()
      .where('document_id', '=', data.documentId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const index = documentUpdates.findIndex(({ id }) => id === data.updateId);

    // It went away with its node or with an earlier edit.
    if (!node || !document || index === -1) {
      return true;
    }

    const undoneIds = documentUpdates.slice(index).map(({ id }) => id);
    const documentState = await this.workspace.database
      .selectFrom('document_states')
      .selectAll()
      .where('id', '=', data.documentId)
      .executeTakeFirst();

    const model = getNodeModel(node.type);
    const beforeContent = JSON.parse(document.content) as DocumentContent;
    let content: DocumentContent | null = null;
    if (documentState || index > 0) {
      const ydoc = new YDoc(documentState?.state, data.documentId);
      for (const update of documentUpdates.slice(0, index)) {
        ydoc.applyUpdate(update.data);
      }

      content = ydoc.getObject<DocumentContent>();
      if (!model.documentSchema?.safeParse(content).success) {
        throw new Error('Invalid document state');
      }
    }

    const localRevision = BigInt(document.local_revision) + BigInt(1);
    const mentionChanges = checkMentionChanges(
      extractBlocksMentions(document.id, beforeContent.blocks) ?? [],
      content ? (extractBlocksMentions(document.id, content.blocks) ?? []) : []
    );

    const result = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        const written = content
          ? await trx
              .updateTable('documents')
              .returningAll()
              .set({
                content: JSON.stringify(content),
                local_revision: localRevision.toString(),
              })
              .where('id', '=', document.id)
              .where('local_revision', '=', document.local_revision)
              .executeTakeFirst()
          : await trx
              .deleteFrom('documents')
              .returningAll()
              .where('id', '=', document.id)
              .where('local_revision', '=', document.local_revision)
              .executeTakeFirst();

        // It was changed in the meantime.
        if (!written) {
          return undefined;
        }

        await trx
          .deleteFrom('document_updates')
          .where('id', 'in', undoneIds)
          .execute();

        const undoneMutations = await trx
          .deleteFrom('mutations')
          .where('type', '=', 'document.update')
          .where(sql<string>`json_extract(data, '$.updateId')`, 'in', undoneIds)
          .returning('id')
          .execute();

        await keepUndoneChange(trx, {
          type: 'document.update',
          node: mapNode(node),
          before: content,
          after: beforeContent,
        });

        const references = await applyMentionUpdates(
          trx,
          document.id,
          this.workspace.userId,
          document.updated_at ?? document.created_at,
          mentionChanges
        );

        return {
          document: written,
          mutationIds: undoneMutations.map(({ id }) => id),
          ...references,
        };
      });

    if (!result) {
      return false;
    }

    const workspace = {
      workspaceId: this.workspace.workspaceId,
      userId: this.workspace.userId,
      accountId: this.workspace.accountId,
    };

    // An open editor has to know before the edits leave its list.
    eventBus.publish({
      type: 'document.updates.undone',
      userId: this.workspace.userId,
      documentId: document.id,
      updateIds: undoneIds,
      mutationIds: result.mutationIds,
    });

    if (content) {
      eventBus.publish({
        type: 'document.updated',
        workspace,
        document: mapDocument(result.document),
      });
    } else {
      eventBus.publish({
        type: 'document.deleted',
        workspace,
        documentId: document.id,
      });
    }

    for (const updateId of undoneIds) {
      eventBus.publish({
        type: 'document.update.deleted',
        workspace,
        documentId: document.id,
        updateId,
      });
    }

    eventBus.publish({
      type: 'document.outbox.changed',
      userId: this.workspace.userId,
      documentIds: [document.id],
    });

    for (const createdNodeReference of result.createdNodeReferences) {
      eventBus.publish({
        type: 'node.reference.created',
        workspace,
        nodeReference: mapNodeReference(createdNodeReference),
      });
    }

    for (const deletedNodeReference of result.deletedNodeReferences) {
      eventBus.publish({
        type: 'node.reference.deleted',
        workspace,
        nodeReference: mapNodeReference(deletedNodeReference),
      });
    }

    return true;
  }

  public async syncServerDocumentUpdate(data: SyncDocumentUpdateData) {
    for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
      try {
        const result = await this.trySyncDocumentUpdate(data);
        if (result) {
          return;
        }
      } catch (error) {
        debug(`Failed to sync document update ${data.id}: ${error}`);
      }
    }
    throw new Error('Document synchronization did not persist the update');
  }

  private async trySyncDocumentUpdate(
    data: SyncDocumentUpdateData
  ): Promise<boolean> {
    const document = await this.workspace.database
      .selectFrom('documents')
      .selectAll()
      .where('id', '=', data.documentId)
      .executeTakeFirst();

    const documentState = await this.workspace.database
      .selectFrom('document_states')
      .selectAll()
      .where('id', '=', data.documentId)
      .executeTakeFirst();

    // A document may be committed before the stream checkpoint is persisted.
    // Replaying the window must leave that confirmed document intact.
    if (
      document &&
      documentState &&
      BigInt(documentState.revision) >= BigInt(data.revision)
    ) {
      return true;
    }

    const documentUpdates = await this.workspace.database
      .selectFrom('document_updates')
      .selectAll()
      .where('document_id', '=', data.documentId)
      .orderBy('id', 'asc')
      .execute();

    const acknowledgedUpdates = new Set([
      data.id,
      ...(data.mergedUpdates?.map((update) => update.id) ?? []),
    ]);

    const ydoc = new YDoc(documentState?.state, data.documentId);
    ydoc.applyUpdate(data.data);

    const serverState = ydoc.getState();
    const serverRevision = data.revision;

    for (const update of documentUpdates) {
      if (acknowledgedUpdates.has(update.id)) {
        continue;
      }

      ydoc.applyUpdate(update.data);
    }

    const content = ydoc.getObject<DocumentContent>();

    const localRevision = document
      ? BigInt(document?.local_revision) + BigInt(1)
      : BigInt(0);

    const updatesToDelete = documentUpdates
      .filter((update) => acknowledgedUpdates.has(update.id))
      .map((update) => update.id);

    const beforeContent = JSON.parse(
      document?.content ?? '{}'
    ) as DocumentContent;
    const beforeMentions =
      extractBlocksMentions(data.documentId, beforeContent.blocks) ?? [];
    const afterMentions =
      extractBlocksMentions(data.documentId, content.blocks) ?? [];
    const mentionChanges = checkMentionChanges(beforeMentions, afterMentions);

    if (document) {
      const {
        updatedDocument,
        upsertedState,
        deletedUpdates,
        createdNodeReferences,
        deletedNodeReferences,
      } = await this.workspace.database.transaction().execute(async (trx) => {
        const updatedDocument = await trx
          .updateTable('documents')
          .returningAll()
          .set({
            content: JSON.stringify(content),
            server_revision: serverRevision,
            local_revision: localRevision.toString(),
            updated_at: data.createdAt,
            updated_by: data.createdBy,
          })
          .where('id', '=', data.documentId)
          .where('local_revision', '=', document.local_revision)
          .executeTakeFirst();

        if (!updatedDocument) {
          throw new Error('Failed to update document');
        }

        const upsertedState = await trx
          .insertInto('document_states')
          .returningAll()
          .values({
            id: data.documentId,
            state: serverState,
            revision: serverRevision,
          })
          .onConflict((cb) =>
            cb
              .column('id')
              .doUpdateSet({
                state: serverState,
                revision: serverRevision,
              })
              .where('revision', '=', documentState?.revision ?? '0')
          )
          .executeTakeFirst();

        if (!upsertedState) {
          throw new Error('Failed to update document state');
        }

        const deletedUpdates = await trx
          .deleteFrom('document_updates')
          .returningAll()
          .where('id', 'in', updatesToDelete)
          .execute();

        const { createdNodeReferences, deletedNodeReferences } =
          await applyMentionUpdates(
            trx,
            data.documentId,
            this.workspace.userId,
            data.createdAt,
            mentionChanges
          );

        return {
          updatedDocument,
          upsertedState,
          deletedUpdates,
          createdNodeReferences,
          deletedNodeReferences,
        };
      });

      if (!updatedDocument) {
        return false;
      }

      eventBus.publish({
        type: 'document.updated',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        document: mapDocument(updatedDocument),
      });

      if (upsertedState) {
        eventBus.publish({
          type: 'document.state.updated',
          workspace: {
            workspaceId: this.workspace.workspaceId,
            userId: this.workspace.userId,
            accountId: this.workspace.accountId,
          },
          documentState: mapDocumentState(upsertedState),
        });
      }

      if (deletedUpdates) {
        for (const update of deletedUpdates) {
          eventBus.publish({
            type: 'document.update.deleted',
            workspace: {
              workspaceId: this.workspace.workspaceId,
              userId: this.workspace.userId,
              accountId: this.workspace.accountId,
            },
            documentId: data.documentId,
            updateId: update.id,
          });
        }
      }

      for (const createdNodeReference of createdNodeReferences) {
        eventBus.publish({
          type: 'node.reference.created',
          workspace: {
            workspaceId: this.workspace.workspaceId,
            userId: this.workspace.userId,
            accountId: this.workspace.accountId,
          },
          nodeReference: mapNodeReference(createdNodeReference),
        });
      }

      for (const deletedNodeReference of deletedNodeReferences) {
        eventBus.publish({
          type: 'node.reference.deleted',
          workspace: {
            workspaceId: this.workspace.workspaceId,
            userId: this.workspace.userId,
            accountId: this.workspace.accountId,
          },
          nodeReference: mapNodeReference(deletedNodeReference),
        });
      }
    } else {
      const { createdDocument, createdState, createdNodeReferences } =
        await this.workspace.database.transaction().execute(async (trx) => {
          const createdDocument = await trx
            .insertInto('documents')
            .returningAll()
            .values({
              id: data.documentId,
              content: JSON.stringify(content),
              server_revision: serverRevision,
              local_revision: localRevision.toString(),
              created_at: data.createdAt,
              created_by: data.createdBy,
            })
            .onConflict((cb) => cb.doNothing())
            .executeTakeFirst();

          if (!createdDocument) {
            throw new Error('Failed to create document');
          }

          const createdState = await trx
            .insertInto('document_states')
            .returningAll()
            .values({
              id: data.documentId,
              state: serverState,
              revision: serverRevision,
            })
            .onConflict((cb) => cb.doNothing())
            .executeTakeFirst();

          if (!createdState) {
            throw new Error('Failed to create document state');
          }

          const { createdNodeReferences } = await applyMentionUpdates(
            trx,
            data.documentId,
            this.workspace.userId,
            data.createdAt,
            mentionChanges
          );

          return { createdDocument, createdState, createdNodeReferences };
        });

      if (!createdDocument) {
        return false;
      }

      eventBus.publish({
        type: 'document.updated',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        document: mapDocument(createdDocument),
      });

      eventBus.publish({
        type: 'document.state.updated',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        documentState: mapDocumentState(createdState),
      });

      for (const createdNodeReference of createdNodeReferences) {
        eventBus.publish({
          type: 'node.reference.created',
          workspace: {
            workspaceId: this.workspace.workspaceId,
            userId: this.workspace.userId,
            accountId: this.workspace.accountId,
          },
          nodeReference: mapNodeReference(createdNodeReference),
        });
      }
    }

    return true;
  }
}
