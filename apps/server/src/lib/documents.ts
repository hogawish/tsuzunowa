import type { Transaction } from 'kysely';
import { cloneDeep } from 'lodash-es';

import {
  AccountStatus,
  CanUpdateDocumentContext,
  DocumentContent,
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  NodeModel,
  UpdateDocumentMutationData,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { decodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  editDeletedDocument,
  isBeingDeleted,
} from '@colanode/server/lib/deleted-node-edits';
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

const COMMITTED_DOCUMENT_MAX_WEIGHT = 1024 * 1024;
const COMMITTED_DOCUMENT_TOTAL_WEIGHT = 16 * COMMITTED_DOCUMENT_MAX_WEIGHT;
const COMMITTED_DOCUMENT_MAX_COUNT = 128;

type CommittedMutationDocument = {
  revision: string;
  workspaceId: string;
  rootId: string;
  ydoc: YDoc;
  updateBytes: number;
  weight: number;
};

const committedMutationDocuments = new Map<string, CommittedMutationDocument>();
let committedDocumentWeight = 0;

// Transfer ownership to the serialized writer. Validation and database failures
// discard its modified instance instead of exposing it to a later write.
const takeCommittedMutationDocument = (
  documentId: string
): CommittedMutationDocument | undefined => {
  const cached = committedMutationDocuments.get(documentId);
  if (!cached) return;

  committedMutationDocuments.delete(documentId);
  committedDocumentWeight -= cached.weight;
  return cached;
};

eventBus.subscribe((event) => {
  if (event.type === 'node.deleted') {
    takeCommittedMutationDocument(event.nodeId);
    if (event.nodeId !== event.rootId) return;
  } else if (event.type !== 'workspace.deleted') {
    return;
  }
  for (const [id, cached] of committedMutationDocuments) {
    if (
      cached.workspaceId === event.workspaceId &&
      (event.type === 'workspace.deleted' || cached.rootId === event.rootId)
    ) {
      takeCommittedMutationDocument(id);
    }
  }
});

const rememberCommittedMutationDocument = (
  documentId: string,
  workspaceId: string,
  rootId: string,
  revision: string,
  ydoc: YDoc,
  updateBytes: number,
  body: string
): void => {
  // The byte count of all reconstructed and applied updates plus the current
  // body gives an eviction weight without encoding the entire Y.Doc each time.
  // It is a cache budget, not a measurement of the process heap.
  const weight = updateBytes + Buffer.byteLength(body);
  if (weight > COMMITTED_DOCUMENT_MAX_WEIGHT) return;

  while (
    committedDocumentWeight + weight > COMMITTED_DOCUMENT_TOTAL_WEIGHT ||
    committedMutationDocuments.size >= COMMITTED_DOCUMENT_MAX_COUNT
  ) {
    const oldest = committedMutationDocuments.keys().next().value;
    if (oldest === undefined) break;
    takeCommittedMutationDocument(oldest);
  }

  committedMutationDocuments.set(documentId, {
    revision,
    workspaceId,
    rootId,
    ydoc,
    updateBytes,
    weight,
  });
  committedDocumentWeight += weight;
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

/** Puts an edit into a body, whether or not its page was deleted since. */
export const applyDocumentEdit = (
  ydoc: YDoc,
  mutation: UpdateDocumentMutationData,
  schema: NonNullable<NodeModel['documentSchema']>
):
  | { refused: MutationStatus }
  | { delta: Uint8Array; serializedContent: string } => {
  const delta = decodeState(mutation.data);
  const applied = ydoc.applyEdit(delta, mutation.form);
  // The device keeps it, and a newer app there makes it anew.
  if (applied === 'wait')
    return { refused: MutationStatus.INTERNAL_SERVER_ERROR };
  if (applied === 'refused') return { refused: MutationStatus.BAD_REQUEST };
  const content = ydoc.getObject<DocumentContent>();
  if (!schema.safeParse(content).success)
    return { refused: MutationStatus.BAD_REQUEST };
  return { delta, serializedContent: JSON.stringify(content) };
};

/** Stores an edit on top of the revision that it was put into. */
export const persistDocumentEdit = async (
  trx: Transaction<DatabaseSchema>,
  {
    workspace,
    mutation,
    edit: { delta, serializedContent },
    rootId,
    revision,
  }: {
    workspace: WorkspaceContext;
    mutation: UpdateDocumentMutationData;
    edit: { delta: Uint8Array; serializedContent: string };
    rootId: string;
    revision: string | undefined;
  }
) => {
  const createdDocumentUpdate = await trx
    .insertInto('document_updates')
    .returning('revision')
    .values({
      id: mutation.updateId,
      document_id: mutation.documentId,
      root_id: rootId,
      workspace_id: workspace.id,
      data: delta,
      created_at: new Date(mutation.createdAt),
      created_by: workspace.user.id,
      merged_updates: null,
    })
    .executeTakeFirst();

  if (!createdDocumentUpdate) {
    throw new Error('Failed to create document update');
  }

  const updatedDocument = revision
    ? await trx
        .updateTable('documents')
        .returning('revision')
        .set({
          content: serializedContent,
          updated_at: new Date(mutation.createdAt),
          updated_by: workspace.user.id,
          revision: createdDocumentUpdate.revision,
        })
        .where('id', '=', mutation.documentId)
        .where('revision', '=', revision)
        .executeTakeFirst()
    : await trx
        .insertInto('documents')
        .returning('revision')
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
};

const tryUpdateDocumentFromMutation = async (
  workspace: WorkspaceContext,
  mutation: UpdateDocumentMutationData
): Promise<ConcurrentUpdateResult<MutationStatus>> => {
  const tree = await fetchNodeTree(mutation.documentId);
  if (tree.length === 0) {
    const status = await editDeletedDocument(workspace, mutation);
    return status === null
      ? { type: 'retry' }
      : { type: 'success', output: status };
  }
  if (await isBeingDeleted(tree))
    return { type: 'success', output: MutationStatus.INTERNAL_SERVER_ERROR };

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

  const previous = takeCommittedMutationDocument(mutation.documentId);
  const cached =
    previous &&
    previous.revision === document?.revision &&
    previous.workspaceId === workspace.id &&
    previous.rootId === node.root_id
      ? previous
      : undefined;
  const ydoc = cached?.ydoc ?? new YDoc(null, mutation.documentId);
  let updateBytes = cached?.updateBytes ?? 0;
  if (!cached) {
    const documentUpdates = await database
      .selectFrom('document_updates')
      .where('document_id', '=', mutation.documentId)
      .select('data')
      .execute();
    for (const update of documentUpdates) {
      ydoc.applyUpdate(update.data);
      updateBytes += update.data.byteLength;
    }
  }

  const edit = applyDocumentEdit(ydoc, mutation, model.documentSchema);
  if ('refused' in edit) return { type: 'success', output: edit.refused };
  updateBytes += edit.delta.byteLength;

  try {
    const { updatedDocument } = await database.transaction().execute((trx) =>
      persistDocumentEdit(trx, {
        workspace,
        mutation,
        edit,
        rootId: node.root_id,
        revision: document?.revision,
      })
    );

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

    rememberCommittedMutationDocument(
      mutation.documentId,
      workspace.id,
      node.root_id,
      updatedDocument.revision,
      ydoc,
      updateBytes,
      edit.serializedContent
    );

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

  const current = await database
    .selectFrom('documents')
    .select('revision')
    .where('id', '=', input.documentId)
    .executeTakeFirst();
  const revision = current?.revision ?? null;
  if (
    input.expectedRevision !== undefined &&
    revision !== input.expectedRevision
  ) {
    return { type: 'error', error: 'Document revision changed' };
  }

  const documentUpdates = await database
    .selectFrom('document_updates')
    .where('document_id', '=', input.documentId)
    .selectAll()
    .execute();

  const ydoc = new YDoc(null, input.documentId);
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

  try {
    const { updatedDocument } = await database.transaction().execute((trx) =>
      persistDocumentUpdate(
        trx,
        {
          documentId: input.documentId,
          workspaceId: input.workspaceId,
          userId: input.userId,
          // Whoever writes in the meantime comes first, and this starts over.
          expectedRevision: revision,
          rootId: node.root_id,
        },
        update,
        content
      )
    );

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

// Callers can commit the CRDT delta and other changes together. A stale
// expected revision throws so that all writes in the transaction roll back.
export async function persistDocumentUpdate(
  trx: Transaction<DatabaseSchema>,
  input: Pick<
    UpdateDocumentInput,
    'documentId' | 'workspaceId' | 'userId'
  > & { rootId: string; expectedRevision: string | null },
  update: Uint8Array,
  content: DocumentContent
) {
  const date = new Date();
  const updateId = generateId(IdType.Update);
  const createdDocumentUpdate = await trx
    .insertInto('document_updates')
    .returningAll()
    .values({
      id: updateId,
      document_id: input.documentId,
      root_id: input.rootId,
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
          .onConflict((cb) => cb.column('id').doNothing())
          .executeTakeFirst();

  if (!updatedDocument) {
    throw new Error('Failed to update document');
  }

  return {
    updatedDocument,
    createdDocumentUpdate,
  };
}
