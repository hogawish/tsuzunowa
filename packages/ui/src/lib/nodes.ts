import {
  Collection,
  OperationType,
  TransactionWithMutations,
} from '@tanstack/react-db';
import { cloneDeep, isEqual } from 'lodash-es';
import { toast } from 'sonner';

import { mapNodeAttributes } from '@colanode/client/lib';
import type {
  MutationInput,
  NodeUpdateMutationInput,
} from '@colanode/client/mutations';
import {
  LocalNode,
  NodeCollaborator,
  NodeReaction,
} from '@colanode/client/types';
import { extractNodeCollaborators, Node } from '@colanode/core';
import type { SaveSharedRecord } from '@colanode/ui/contexts/record';
import { noteWhenLeaving } from '@colanode/ui/lib/left-changes';
import { describeNode } from '@colanode/ui/lib/node-changes';
import { reportUndone } from '@colanode/ui/lib/unsaved-changes';

// Several boxes of one row save on their own. They wait for each other, and go
// on from what this screen has saved itself, so that only what somebody else
// has changed is a conflict.
const savedRevisions = new WeakMap<object, Map<string, string>>();
const savesOfCollection = new WeakMap<object, Promise<unknown>>();

export const applySharedRecordTransaction = (
  transaction: TransactionWithMutations<LocalNode, OperationType>,
  save: SaveSharedRecord
) => {
  const { collection } = transaction.mutations[0];
  const run = () => saveSharedRecords(transaction, save);
  const saved = (savesOfCollection.get(collection) ?? Promise.resolve()).then(
    run,
    run
  );
  savesOfCollection.set(collection, saved);
  return saved;
};

const saveSharedRecords = async (
  transaction: TransactionWithMutations<LocalNode, OperationType>,
  save: SaveSharedRecord
) => {
  for (const { original, modified, collection } of transaction.mutations) {
    if (
      !('type' in original) ||
      original.type !== 'record' ||
      modified.type !== 'record'
    )
      continue;
    const keys = new Set([
      ...Object.keys(original.fields),
      ...Object.keys(modified.fields),
    ]);
    const fields = Object.fromEntries(
      [...keys]
        .filter((key) => !isEqual(original.fields[key], modified.fields[key]))
        .map((key) => [key, modified.fields[key] ?? null])
    );
    const own = savedRevisions.get(collection) ?? new Map<string, string>();
    savedRevisions.set(collection, own);
    let expectedRevision = original.serverRevision;
    for (let next; (next = own.get(expectedRevision)); )
      expectedRevision = next;
    // Clearing a converted field updates its older IDs on the server too.
    const revision = await save({
      expectedRevision,
      ...(original.name !== modified.name && { name: modified.name }),
      fields,
    });
    if (revision !== expectedRevision) own.set(expectedRevision, revision);
  }
};

export const buildNodeCollaborators = (nodes: Node[]): NodeCollaborator[] => {
  const collaborators: Record<string, NodeCollaborator> = {};

  for (const node of nodes) {
    const nodeCollaborators = extractNodeCollaborators(node);

    for (const [collaboratorId, role] of Object.entries(nodeCollaborators)) {
      collaborators[collaboratorId] = {
        nodeId: node.id,
        collaboratorId,
        role,
      };
    }
  }

  return Object.values(collaborators);
};

/**
 * Metadata for a write whose caller says itself that it was not saved. Without
 * it, the person is told here. Either way the transaction is rejected, which
 * takes the write back.
 */
export const callerReportsUnsaved = { callerReportsUnsaved: true };

const isReportedByCaller = (metadata: unknown) =>
  (metadata as Partial<typeof callerReportsUnsaved> | undefined)
    ?.callerReportsUnsaved === true;

/** The worker answered, and what it was asked to do is not saved. */
class NotSavedError extends Error {}

/**
 * Runs a write in the worker. It answers once the write is in the local
 * database, whether or not the server can be reached, so being offline is not
 * a failure here. When it does not answer at all, the call itself rejects and
 * nobody knows whether the write was saved.
 */
const execute = async <T extends MutationInput>(input: T) => {
  const result = await window.colanode.executeMutation(input);
  if (
    !result.success ||
    (result.output as { success?: boolean }).success === false
  )
    throw new NotSavedError();
};

const executeUpdate = async (input: NodeUpdateMutationInput) => {
  const note = noteWhenLeaving(input);
  try {
    await execute(input);
  } catch (error) {
    // The page was left in the middle of it, and came back.
    const again = note.getAgain();
    if (error instanceof NotSavedError || !again) throw error;
    await execute(again);
  } finally {
    note.forget();
  }
};

export const applyNodeTransaction = async (
  userId: string,
  transaction: TransactionWithMutations<LocalNode, OperationType>
) => {
  try {
    await saveNodeTransaction(userId, transaction);
  } finally {
    // A write stops being shown from the transaction once this ends. What the
    // database said about it has to be in the collection by then, or the
    // value from before the write would show for a moment.
    const collection = transaction.mutations[0]?.collection as
      | { utils?: { flush?: () => void } }
      | undefined;
    collection?.utils?.flush?.();
  }
};

const saveNodeTransaction = async (
  userId: string,
  transaction: TransactionWithMutations<LocalNode, OperationType>
) => {
  const created: string[] = [];
  for (const mutation of transaction.mutations) {
    const node = mutation.modified;
    try {
      if (mutation.type === 'insert') {
        await execute({
          type: 'node.create',
          userId,
          nodeId: node.id,
          attributes: mapNodeAttributes(node),
        });
        created.push(node.id);
      } else if (mutation.type === 'update') {
        await executeUpdate({
          type: 'node.update',
          userId,
          nodeId: mutation.key,
          before: mapNodeAttributes(cloneDeep(mutation.original as LocalNode)),
          attributes: mapNodeAttributes(cloneDeep(node)),
        });
      } else if (mutation.type === 'delete') {
        await execute({
          type: 'node.delete',
          userId,
          nodeId: mutation.key,
        });
      }
    } catch (error) {
      const isUnknown = !(error instanceof NotSavedError);
      // Most callers do not look at the result, and it is reported here.
      transaction.isPersisted.promise.catch(() => {});

      if (!isReportedByCaller(mutation.metadata)) {
        if (mutation.type === 'delete') {
          toast.error(`Could not delete ${describeNode(node)}.`);
        } else {
          const writes = transaction.mutations.filter(
            ({ type }) => type === mutation.type
          );
          reportUndone(
            mutation.collection as unknown as Collection<LocalNode, string>,
            writes.map(({ type, original, modified }) => ({
              before: type === 'update' ? (original as LocalNode) : undefined,
              after: modified,
            }))
          );
        }
      }

      // Nodes that are created together belong together: a database without
      // its view cannot be used, and a second attempt would make another one.
      for (const nodeId of created.reverse())
        await execute({ type: 'node.delete', userId, nodeId }).catch(() => {});

      if (isUnknown) throw error;
      throw new Error(
        mutation.type === 'insert'
          ? `Could not create ${describeNode(transaction.mutations[0].modified)}.`
          : mutation.type === 'update'
            ? `Could not save the change to ${describeNode(mutation.original as LocalNode)}.`
            : `Could not delete ${describeNode(node)}.`
      );
    }
  }
};

export const applyNodeReactionTransaction = async (
  userId: string,
  transaction: TransactionWithMutations<NodeReaction, OperationType>
) => {
  try {
    for (const mutation of transaction.mutations) {
      if (mutation.type === 'update') continue;
      const { nodeId, collaboratorId, reaction } = mutation.modified;
      await execute({
        type:
          mutation.type === 'insert'
            ? 'node.reaction.create'
            : 'node.reaction.delete',
        userId,
        nodeId,
        collaboratorId,
        reaction,
      });
    }
  } catch (error) {
    transaction.isPersisted.promise.catch(() => {});
    // It is taken back on the screen, which says enough.
    throw error;
  }
};

export const buildNodeReactionKey = (
  nodeId: string,
  collaboratorId: string,
  reaction: string
) => {
  return `${nodeId}.${collaboratorId}.${reaction}`;
};
