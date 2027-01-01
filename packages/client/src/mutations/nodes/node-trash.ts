import type {
  DeletedNode,
  DeletedNodeList,
  DeletedNodeListInput,
  DeletedNodeRestoreResult,
} from '@colanode/core';

/** The trash is on the server. Nothing of it is kept on the device. */
export type NodeTrashMutationInput = {
  type: 'node.trash';
  userId: string;
} & (
  | ({ action: 'list' } & DeletedNodeListInput)
  | { action: 'undo' | 'read' | 'restore' | 'delete-forever'; nodeId: string }
);

export type NodeTrashMutationOutput =
  | { action: 'list'; result: DeletedNodeList }
  /** False if the server has deleted it already, and has to restore it. */
  | { action: 'undo'; result: boolean }
  /** Null if there is nothing that this person can restore. */
  | { action: 'read'; result: DeletedNode | null }
  /** Null while it is still going on. Asking again waits for the rest. */
  | { action: 'restore'; result: DeletedNodeRestoreResult | null }
  | { action: 'delete-forever' };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.trash': {
      input: NodeTrashMutationInput;
      output: NodeTrashMutationOutput;
    };
  }
}
