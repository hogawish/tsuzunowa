import { createContext, useContext } from 'react';

import type { LocalNode } from '@colanode/client/types';
import { extractNodeRole, type NodeRole } from '@colanode/core';
import { useSidebarSpace } from '@colanode/ui/components/layouts/sidebars/use-sidebar-space';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

/** What is above the items that are shown, down from the space. */
export const SidebarPathContext = createContext<readonly LocalNode[]>([]);

/** What this person may do with an item of the sidebar. */
export const useSidebarRole = (node: LocalNode): NodeRole | null => {
  const { userId, groupRoles } = useWorkspace();
  const space = useSidebarSpace(node.rootId);
  const above = useContext(SidebarPathContext);
  return space
    ? extractNodeRole([space, ...above, node], userId, groupRoles)
    : null;
};
