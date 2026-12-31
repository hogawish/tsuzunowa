/** Moves a whole workspace from this device to the server, step by step. */
export type WorkspaceMoveMutationInput = {
  type: 'workspace.move';
  accountId: string;
  moveId: string;
} & (
  | {
      /** Makes the workspace, hidden from everybody else until it is opened. */
      action: 'start';
      sourceId: string;
      name: string;
      requestId?: string;
      items: number;
      bytes: number;
      /** It was made before. When it is gone, no other takes its place. */
      resume: boolean;
    }
  | { action: 'open' }
  | { action: 'cancel' }
);

export type WorkspaceMoveMutationOutput =
  | { state: 'ready'; workspaceId: string; userId: string }
  /** Nothing of it is on the server. */
  | { state: 'gone' }
  /** The server does not take it, and trying again changes nothing. */
  | { state: 'refused'; message: string };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.move': {
      input: WorkspaceMoveMutationInput;
      output: WorkspaceMoveMutationOutput;
    };
  }
}
