import type { WorkspaceCollections } from '@colanode/ui/collections';

/** Puts a page in the sidebar of a Space it does not belong to, or takes it out. */
export const setPageReference = (
  nodes: WorkspaceCollections['nodes'],
  spaceId: string,
  pageId: string,
  add: boolean
) =>
  nodes.update(spaceId, (draft) => {
    if (draft.type !== 'space') return;
    const updated = { ...draft.pageReferences };
    if (add) updated[pageId] = true;
    else delete updated[pageId];
    draft.pageReferences = updated;
  });
