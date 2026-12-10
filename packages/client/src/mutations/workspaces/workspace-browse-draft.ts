import type { BrowseDraftState } from '@colanode/client/types/browse-drafts';

export type WorkspaceBrowseDraftInput = {
  type: 'workspace.browse.draft';
  userId: string;
  documentId: string;
  draftId: string;
} & (
  | { action: 'write'; draft: BrowseDraftState }
  | { action: 'restore'; nextId: string }
  | { action: 'discard' }
);

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.browse.draft': {
      input: WorkspaceBrowseDraftInput;
      output: { restored?: BrowseDraftState };
    };
  }
}
