import { createContext, useContext } from 'react';

import type { LibraryHandoff } from '@colanode/client/services';
import { LocalNode } from '@colanode/client/types';
import { NodeRole } from '@colanode/core';

export type NodeContextValue<T extends LocalNode = LocalNode> = {
  node: T;
  breadcrumb: LocalNode[];
  root: LocalNode;
  role: NodeRole;
  /** The archived item this is, or is inside of. Nobody edits it then. */
  archived?: { id: string; name: string; at: string; by: string };
  /** The page it is moved with to a shared workspace. The same holds then. */
  handoff?: LibraryHandoff;
};

export const NodeContext = createContext<NodeContextValue | null>(null);

export const useNode = <T extends LocalNode = LocalNode>() => {
  const context = useContext(NodeContext) as NodeContextValue<T> | null;

  if (!context) {
    throw new Error('useNode must be used within a NodeProvider');
  }

  return context;
};
