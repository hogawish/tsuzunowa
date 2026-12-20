import { eq, useLiveQuery } from '@tanstack/react-db';
import { ReactNode, useEffect } from 'react';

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

const MissingNodeStatus = ({ userId }: { userId: string }) => {
  const syncing = useRootsSyncing(userId);
  return (
    <div className="p-6">
      {syncing ? (
        <SyncIndicator
          kind="loading"
          message="This content is not on this device. Workspace sync is pending."
        />
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          This content is unavailable. Your access may have changed or it may
          have been deleted.
        </p>
      )}
    </div>
  );
};

export const NodeProvider = ({
  nodeId,
  children,
  fallback,
}: NodeProviderProps) => {
  const workspace = useWorkspace();
  const chatEnabled = useChatEnabled();

  const nodeQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.id, nodeId))
        .findOne(),
    [workspace.userId, nodeId]
  );

  const node = nodeQuery.data;
  // Two different waits: finding the node the screen was asked for, and
  // walking up to the root, which decides what the person may see.
  const resolved = !nodeQuery.isLoading && node !== undefined;
  const atRoot = resolved && !node?.parentId;
  useEffect(() => {
    if (!resolved) return;
    window.colanode?.markRenderStage?.('node-target-resolved');
    if (atRoot) window.colanode?.markRenderStage?.('node-ancestors-resolved');
  }, [resolved, atRoot]);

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
    return fallback ?? <MissingNodeStatus userId={workspace.userId} />;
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
