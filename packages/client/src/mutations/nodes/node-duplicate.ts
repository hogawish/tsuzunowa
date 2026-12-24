export type NodeDuplicateMutationInput = {
  type: 'node.duplicate';
  userId: string;
  /** The page or record to copy. */
  nodeId: string;
  /** The id the copy gets. Asking again with the same id makes no second copy. */
  duplicateId: string;
};

export type NodeDuplicateReport = {
  /** The new page or record. */
  nodeId: string;
  /** Names of the attachments that have no copy. */
  missingFiles: string[];
  /** How many pages, folders and databases under the source have no copy. */
  skippedChildren: number;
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
