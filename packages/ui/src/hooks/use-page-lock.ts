import { useCallback } from 'react';

import type { LocalPageNode, LocalRecordNode } from '@colanode/client/types';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

/** Locks or unlocks a page. For whoever can edit it. */
export const usePageLock = (page: LocalPageNode | LocalRecordNode) => {
  const { collections } = useWorkspace();
  return useCallback(
    (locked: boolean) => {
      if (!collections.nodes.has(page.id)) return;
      collections.nodes.update(page.id, (draft) => {
        if (draft.type === page.type) draft.locked = locked;
      });
    },
    [collections, page.id, page.type]
  );
};
