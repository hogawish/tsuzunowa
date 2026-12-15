import { eq, useLiveQuery } from '@tanstack/react-db';
import { ReactNode } from 'react';

import { LocalNode } from '@colanode/client/types';
import { extractNodeRole, getIdType, IdType } from '@colanode/core';
import { SyncIndicator } from '@colanode/ui/components/ui/sync-indicator';
import { NodeContext, NodeContextValue } from '@colanode/ui/contexts/node';
import { useChatEnabled } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useRootsSyncing } from '@colanode/ui/hooks/use-roots-syncing';

const buildContextValue = (
  node: LocalNode,
  parentContext: NodeContextValue | null,
  userId: string,
  groupRoles?: Record<string, import('@colanode/core').NodeRole>
): NodeContextValue | null => {
  const breadcrumb = parentContext
    ? [...parentContext.breadcrumb, node]
    : [node];
  const root = parentContext ? parentContext.root : node;
  const role = extractNodeRole(root, userId, groupRoles);

  if (!role) return null;

  return {
    node,
    breadcrumb,
    root,
    role,
  };
};

type NodeProviderProps = {
  nodeId: string;
  children: ReactNode;
  fallback?: ReactNode;
};

export const NodeProvider = ({
  nodeId,
  children,
  fallback,
}: NodeProviderProps) => {
  const workspace = useWorkspace();
  const chatEnabled = useChatEnabled();
  const syncing = useRootsSyncing(workspace.userId);

  const nodeQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.id, nodeId))
        .findOne(),
    [workspace.userId, nodeId]
  );

  const node = nodeQuery.data;
  const type = getIdType(nodeId);
  if (
    !chatEnabled &&
    (type === IdType.Channel ||
      type === IdType.Chat ||
      node?.type === 'channel' ||
      node?.type === 'chat')
  ) {
    return (
      <p role="status" className="p-6 text-sm text-muted-foreground">
        Chat is turned off on this server.
      </p>
    );
  }

  if (nodeQuery.isLoading) {
    return null;
  }

  if (!node) {
    // A node still on its way looks exactly like one that was deleted. While
    // the space is being read, say it has not arrived and keep waiting: the
    // query above renders it the moment it lands, with no reload.
    const missing = syncing ? (
      <div className="p-6">
        <SyncIndicator
          kind="loading"
          message="This content has not arrived on this device yet."
        />
      </div>
    ) : (
      <p role="status" className="p-6 text-sm text-muted-foreground">
        This content is unavailable. Your access may have changed or it may have
        been deleted.
      </p>
    );
    return fallback ?? missing;
  }

  const renderNode = (parentContext: NodeContextValue | null) => {
    const value = buildContextValue(
      node,
      parentContext,
      workspace.userId,
      workspace.groupRoles
    );
    if (!value) {
      if (fallback !== undefined) return fallback;
      return (
        <p role="status" className="p-6 text-sm text-muted-foreground">
          You no longer have access to this content.
        </p>
      );
    }
    return (
      <NodeContext.Provider value={value}>{children}</NodeContext.Provider>
    );
  };

  if (node.parentId) {
    return (
      <NodeProvider nodeId={node.parentId} fallback={fallback}>
        <NodeContext.Consumer>{renderNode}</NodeContext.Consumer>
      </NodeProvider>
    );
  }

  return renderNode(null);
};
