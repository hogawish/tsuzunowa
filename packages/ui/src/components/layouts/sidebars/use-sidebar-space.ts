import { eq, useLiveQuery } from '@tanstack/react-db';

import { useSidebarVisibility } from '@colanode/ui/contexts/sidebar-visibility';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const useSidebarSpace = (rootId: string) => {
  const workspace = useWorkspace();
  const contextualSpace = useSidebarVisibility()?.space;
  const inRootSpace = contextualSpace?.id === rootId;
  const root = useLiveQuery(
    (q) =>
      inRootSpace
        ? undefined
        : q
            .from({ nodes: workspace.collections.nodes })
            .where(({ nodes }) => eq(nodes.id, rootId))
            .findOne(),
    [workspace.userId, rootId, inRootSpace]
  );

  if (inRootSpace) return contextualSpace;
  return root.data?.type === 'space' ? root.data : null;
};
