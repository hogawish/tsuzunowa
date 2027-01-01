import type {
  DeletedNode,
  DeletedNodeList,
  DeletedNodeListInput,
  DeletedNodeResult,
} from '@colanode/core';

/** The trash is on the server. Nothing of it is kept on the device. */
export type NodeTrashMutationInput = {
  type: 'node.trash';
  userId: string;
} & (
  | ({ action: 'list' } & DeletedNodeListInput)
  | { action: 'undo' | 'read'; nodeId: string }
  /** At most as many as one request takes. */
  | { action: 'restore' | 'delete-forever'; nodeIds: string[] }
);

export type NodeTrashMutationOutput =
  | { action: 'list'; result: DeletedNodeList }
  /** False if the server has deleted it already, and has to restore it. */
  | { action: 'undo'; result: boolean }
  /** Null if there is nothing that this person can restore. */
  | { action: 'read'; result: DeletedNode | null }
  /**
   * Null while it is still going on, and asking again waits for the same. Those
   * that the server had no time for are missing.
   */
  | {
      action: 'restore' | 'delete-forever';
      result: DeletedNodeResult[] | null;
    };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.trash': {
      input: NodeTrashMutationInput;
      output: NodeTrashMutationOutput;
    };
  }
}
