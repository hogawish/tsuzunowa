export type NodeDuplicateMutationInput = {
  type: 'node.duplicate';
  userId: string;
  /** The page or record to copy. */
  nodeId: string;
  /** The id the copy gets. Asking again with the same id makes no second copy. */
  duplicateId: string;
  /** Where the copy goes: next to the source unless another place is named. */
  parentId?: string;
};

export type NodeDuplicateReport = {
  /** The new page or record. */
  nodeId: string;
  /** Names of the attachments that have no copy. */
  missingFiles: string[];
  /** How many pages and folders under the source were copied with it. */
  copiedChildren: number;
  /** How many pages, folders and databases under the source have no copy. */
  skippedChildren: number;
  /** Whether there may be more of them that this device does not know yet. */
  childrenUnknown: boolean;
  /** Columns whose value has no place in the database the copy went to. */
  skippedFields: string[];
  /** Whether the copy shows a database that it shares with the source. */
  sharesDatabases: boolean;
  /** Whether one of those lives in the source, and so is deleted with it. */
  databasesInSource: boolean;
};

/**
 * Copying the attachments can take longer than a browser tab waits for an
 * answer. "running" means ask again with the same input.
 */
export type NodeDuplicateMutationOutput =
  | { status: 'running' }
  | ({ status: 'done' } & NodeDuplicateReport);

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.duplicate': {
      input: NodeDuplicateMutationInput;
      output: NodeDuplicateMutationOutput;
    };
  }
}
