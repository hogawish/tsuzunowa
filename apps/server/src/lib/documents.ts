import { cloneDeep } from 'lodash-es';

import {
  AccountStatus,
  CanUpdateDocumentContext,
  DocumentContent,
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  UpdateDocumentMutationData,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { decodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import { fetchNode, fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { WorkspaceContext } from '@colanode/server/types/api';
import {
  CreateDocumentInput,
  CreateDocumentOutput,
  UpdateDocumentInput,
} from '@colanode/server/types/documents';
import { ConcurrentUpdateResult } from '@colanode/server/types/nodes';

const logger = createLogger('server:lib:documents');

const UPDATE_RETRIES_LIMIT = 10;

export const createDocument = async (
  input: CreateDocumentInput
): Promise<CreateDocumentOutput | null> => {
  const node = await fetchNode(input.nodeId);
  if (!node) {
    return null;
  }

  const model = getNodeModel(node.type);
  if (!model.documentSchema) {
    return null;
  }

  const ydoc = new YDoc();
  const update = ydoc.update(model.documentSchema, input.content);
  if (!update) {
    return null;
  }

  const content = ydoc.getObject<DocumentContent>();

  const { createdDocument, createdDocumentUpdate } = await database
    .transaction()
    .execute(async (trx) => {
      const createdDocumentUpdate = await trx
        .insertInto('document_updates')
        .returningAll()
        .values({
          id: generateId(IdType.Update),
          document_id: input.nodeId,
          workspace_id: input.workspaceId,
          root_id: node.root_id,
          data: update,
          created_at: new Date(),
          created_by: input.userId,
        })
        .executeTakeFirst();

      if (!createdDocumentUpdate) {
        throw new Error('Failed to create document update');
      }

      const createdDocument = await trx
        .insertInto('documents')
        .returningAll()
        .values({
          id: input.nodeId,
          workspace_id: input.workspaceId,
          content: JSON.stringify(content),
          created_at: new Date(),
          created_by: input.userId,
          revision: createdDocumentUpdate.revision,
        })
        .executeTakeFirst();

      if (!createdDocument) {
        throw new Error('Failed to create document');
      }

      return {
        createdDocument,
        createdDocumentUpdate,
      };
    });

  if (!createdDocument || !createdDocumentUpdate) {
    return null;
  }

  eventBus.publish({
    type: 'document.updated',
    documentId: input.nodeId,
    workspaceId: input.workspaceId,
  });

  eventBus.publish({
    type: 'document.update.created',
    documentId: input.nodeId,
    rootId: node.root_id,
    workspaceId: input.workspaceId,
  });

  return {
    document: createdDocument,
  };
};

// Serialize edits for the same document in this process before reading their
// base state. The revision check still handles direct writes and other APIs.
const documentMutationTails = new Map<string, Promise<void>>();

const MUTATION_SNAPSHOT_MAX_BYTES = 1024 * 1024;
const MUTATION_SNAPSHOT_TOTAL_BYTES = 16 * MUTATION_SNAPSHOT_MAX_BYTES;
const MUTATION_SNAPSHOT_MAX_DOCUMENTS = 1024;

const mutationSnapshots = new Map<
  string,
  { revision: string; state: Uint8Array }
>();
let mutationSnapshotBytes = 0;

// Consume the entry before applying another edit. Only a committed edit may
// repopulate the cache, and the database revision must still match on reuse.
const takeMutationSnapshot = (
  documentId: string,
  revision?: string
): Uint8Array | undefined => {
  const snapshot = mutationSnapshots.get(documentId);
  if (!snapshot) return;

  mutationSnapshots.delete(documentId);
  mutationSnapshotBytes -= snapshot.state.byteLength;
  if (snapshot.revision === revision) return snapshot.state;
};

const rememberMutationSnapshot = (
  documentId: string,
  revision: string,
  document: YDoc
): void => {
  const state = document.getState();
  if (state.byteLength > MUTATION_SNAPSHOT_MAX_BYTES) return;

  while (
    mutationSnapshotBytes + state.byteLength > MUTATION_SNAPSHOT_TOTAL_BYTES ||
    mutationSnapshots.size >= MUTATION_SNAPSHOT_MAX_DOCUMENTS
  ) {
    const oldestDocument = mutationSnapshots.keys().next().value;
    if (oldestDocument === undefined) break;
    takeMutationSnapshot(oldestDocument);
  }

  mutationSnapshots.set(documentId, { revision, state });
  mutationSnapshotBytes += state.byteLength;
};

export const updateDocumentFromMutation = async (
  workspace: WorkspaceContext,
  mutation: UpdateDocumentMutationData
): Promise<MutationStatus> => {
  const previous =
    documentMutationTails.get(mutation.documentId) ?? Promise.resolve();
  const result = previous.then(() =>
    applyDocumentMutation(workspace, mutation)
  );
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  documentMutationTails.set(mutation.documentId, tail);
  try {
    return await result;
  } finally {
    if (documentMutationTails.get(mutation.documentId) === tail)
      documentMutationTails.delete(mutation.documentId);
  }
};

async function applyDocumentMutation(
  workspace: WorkspaceContext,
  mutation: UpdateDocumentMutationData
): Promise<MutationStatus> {
  // The request's membership and group roles may have changed while queued.
  const membership = await database
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select('users.role')
    .where('users.id', '=', workspace.user.id)
    .where('users.workspace_id', '=', workspace.id)
    .where('users.account_id', '=', workspace.user.accountId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .where('accounts.status', '=', AccountStatus.Active)
    .executeTakeFirst();
  if (!membership || membership.role === 'none')
    return MutationStatus.FORBIDDEN;

  const currentWorkspace: WorkspaceContext = {
    ...workspace,
    user: {
      ...workspace.user,
      role: membership.role,
      groupRoles: await getUserSpaceGroupRoles(workspace.id, workspace.user.id),
    },
  };

  for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
    const existingDocumentUpdate = await database
      .selectFrom('document_updates')
      .where('id', '=', mutation.updateId)
      .where('document_id', '=', mutation.documentId)
      .where('workspace_id', '=', workspace.id)
      .select('id')
      .executeTakeFirst();
    if (existingDocumentUpdate) return MutationStatus.OK;

    const result = await tryUpdateDocumentFromMutation(
      currentWorkspace,
      mutation
    );
    if (result.type === 'success') return result.output;
    if (result.type === 'error') return MutationStatus.INTERNAL_SERVER_ERROR;
  }
  return MutationStatus.INTERNAL_SERVER_ERROR;
}

const tryUpdateDocumentFromMutation = async (
  workspace: WorkspaceContext,
  mutation: UpdateDocumentMutationData
): Promise<ConcurrentUpdateResult<MutationStatus>> => {
  const tree = await fetchNodeTree(mutation.documentId);
  if (tree.length === 0) {
    return { type: 'success', output: MutationStatus.NOT_FOUND };
  }

  const node = tree[tree.length - 1];
  if (!node || node.workspace_id !== workspace.id) {
    return { type: 'success', output: MutationStatus.NOT_FOUND };
  }

  const model = getNodeModel(node.type);
  if (!model.documentSchema) {
    return { type: 'success', output: MutationStatus.NOT_FOUND };
  }

  const context: CanUpdateDocumentContext = {
    user: {
      id: workspace.user.id,
      role: workspace.user.role,
      groupRoles: workspace.user.groupRoles,
      workspaceId: workspace.id,
      accountId: workspace.user.accountId,
    },
    node: mapNode(node),
    tree: tree.map((node) => mapNode(node)),
  };

  if (!model.canUpdateDocument(context)) {
    return { type: 'success', output: MutationStatus.FORBIDDEN };
  }

  const document = await database
    .selectFrom('documents')
    .where('id', '=', mutation.documentId)
    .select('revision')
    .executeTakeFirst();

  const snapshot = takeMutationSnapshot(
    mutation.documentId,
    document?.revision
  );
  const ydoc = new YDoc(snapshot);
  if (!snapshot) {
    const documentUpdates = await database
      .selectFrom('document_updates')
      .where('document_id', '=', mutation.documentId)
      .select('data')
      .execute();
    for (const update of documentUpdates) {
      ydoc.applyUpdate(update.data);
    }
  }

  ydoc.applyUpdate(mutation.data);
  const content = ydoc.getObject<DocumentContent>();

  if (!model.documentSchema.safeParse(content).success) {
    return { type: 'success', output: MutationStatus.BAD_REQUEST };
  }
  const serializedContent = JSON.stringify(content);

  try {
    const { updatedDocument, createdDocumentUpdate } = await database
      .transaction()
      .execute(async (trx) => {
        const createdDocumentUpdate = await trx
          .insertInto('document_updates')
          .returning('revision')
          .values({
            id: mutation.updateId,
            document_id: mutation.documentId,
            root_id: node.root_id,
            workspace_id: workspace.id,
            data: decodeState(mutation.data),
            created_at: new Date(mutation.createdAt),
            created_by: workspace.user.id,
            merged_updates: null,
          })
          .executeTakeFirst();

        if (!createdDocumentUpdate) {
          throw new Error('Failed to create document update');
        }

        const updatedDocument = document
          ? await trx
              .updateTable('documents')
              .returning('id')
              .set({
                content: serializedContent,
                updated_at: new Date(mutation.createdAt),
                updated_by: workspace.user.id,
                revision: createdDocumentUpdate.revision,
              })
              .where('id', '=', mutation.documentId)
              .where('revision', '=', document.revision)
              .executeTakeFirst()
          : await trx
              .insertInto('documents')
              .returning('id')
              .values({
                id: mutation.documentId,
                workspace_id: workspace.id,
                content: serializedContent,
                created_at: new Date(mutation.createdAt),
                created_by: workspace.user.id,
                revision: createdDocumentUpdate.revision,
              })
              .onConflict((cb) => cb.doNothing())
              .executeTakeFirst();

        if (!updatedDocument) {
          throw new Error('Failed to create document');
        }

        return {
          updatedDocument,
          createdDocumentUpdate,
        };
      });

    if (!updatedDocument || !createdDocumentUpdate) {
      throw new Error('Failed to update document');
    }

    eventBus.publish({
      type: 'document.updated',
      documentId: mutation.documentId,
      workspaceId: workspace.id,
    });

    eventBus.publish({
      type: 'document.update.created',
      documentId: mutation.documentId,
      rootId: node.root_id,
      workspaceId: workspace.id,
    });

    if (serializedContent.length <= MUTATION_SNAPSHOT_MAX_BYTES) {
      try {
        rememberMutationSnapshot(
          mutation.documentId,
          createdDocumentUpdate.revision,
          ydoc
        );
      } catch (error) {
        logger.warn(error, 'Could not cache the committed document state');
      }
    }

    return {
      type: 'success',
      output: MutationStatus.OK,
    };
  } catch (error) {
    logger.error(error, `Failed to update document`);
    return { type: 'retry' };
  }
};

export const updateDocument = async (
  input: UpdateDocumentInput
): Promise<string | null> => {
  for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
    const result = await tryUpdateDocument(input);

    if (result.type === 'success') {
      return result.output;
    }

    if (result.type === 'error') {
      return null;
    }
  }

  return null;
};

const tryUpdateDocument = async (
  input: UpdateDocumentInput
): Promise<ConcurrentUpdateResult<string>> => {
  const node = await fetchNode(input.documentId);
  if (!node) {
    return { type: 'error', error: 'Node not found' };
  }

  if ('publicationId' in node.attributes && node.attributes.publicationId)
    return { type: 'error', error: 'Published versions are read-only.' };

  const model = getNodeModel(node.type);
  if (!model.documentSchema) {
    return { type: 'error', error: 'Node does not support documents' };
  }

  if (input.expectedRevision !== undefined) {
    const current = await database
      .selectFrom('documents')
      .select('revision')
      .where('id', '=', input.documentId)
      .executeTakeFirst();
    if ((current?.revision ?? null) !== input.expectedRevision) {
      return { type: 'error', error: 'Document revision changed' };
    }
  }

  const documentUpdates = await database
    .selectFrom('document_updates')
    .where('document_id', '=', input.documentId)
    .selectAll()
    .execute();

  const ydoc = new YDoc();
  for (const update of documentUpdates) {
    ydoc.applyUpdate(update.data);
  }

  const currentContent = ydoc.getObject<DocumentContent>();
  const updatedContent = input.updater(cloneDeep(currentContent));
  if (!updatedContent) {
    return { type: 'error', error: 'Failed to update document' };
  }

  const update = ydoc.update(model.documentSchema, updatedContent);
  if (!update) {
    return { type: 'error', error: 'Failed to create document update' };
  }

  const content = ydoc.getObject<DocumentContent>();

  if (!model.documentSchema.safeParse(content).success) {
    return { type: 'error', error: 'Updated content is invalid' };
  }

  const date = new Date();
  const updateId = generateId(IdType.Update);

  try {
    const { updatedDocument, createdDocumentUpdate } = await database
      .transaction()
      .execute(async (trx) => {
        const createdDocumentUpdate = await trx
          .insertInto('document_updates')
          .returningAll()
          .values({
            id: updateId,
            document_id: input.documentId,
            root_id: node.root_id,
            workspace_id: input.workspaceId,
            data: update,
            created_at: date,
            created_by: input.userId,
            merged_updates: null,
          })
          .executeTakeFirst();

        if (!createdDocumentUpdate) {
          throw new Error('Failed to create document update');
        }

        const fields = {
          content: JSON.stringify(content),
          updated_at: date,
          updated_by: input.userId,
          revision: createdDocumentUpdate.revision,
        };
        const updatedDocument =
          typeof input.expectedRevision === 'string'
            ? await trx
                .updateTable('documents')
                .set(fields)
                .where('id', '=', input.documentId)
                .where('revision', '=', input.expectedRevision)
                .returningAll()
                .executeTakeFirst()
            : await trx
                .insertInto('documents')
                .returningAll()
                .values({
                  id: input.documentId,
                  workspace_id: input.workspaceId,
                  content: JSON.stringify(content),
                  created_at: date,
                  created_by: input.userId,
                  revision: createdDocumentUpdate.revision,
                })
                .onConflict((cb) =>
                  input.expectedRevision === null
                    ? cb.column('id').doNothing()
                    : cb.column('id').doUpdateSet(fields)
                )
                .executeTakeFirst();

        if (!updatedDocument) {
          throw new Error('Failed to update document');
        }

        return {
          updatedDocument,
          createdDocumentUpdate,
        };
      });

    if (!updatedDocument || !createdDocumentUpdate) {
      throw new Error('Failed to update document');
    }

    eventBus.publish({
      type: 'document.updated',
      documentId: input.documentId,
      workspaceId: input.workspaceId,
    });

    eventBus.publish({
      type: 'document.update.created',
      documentId: input.documentId,
      rootId: node.root_id,
      workspaceId: input.workspaceId,
    });

    return {
      type: 'success',
      output: updatedDocument.revision,
    };
  } catch (error) {
    logger.error(error, `Failed to update document`);
    return { type: 'retry' };
  }
};
