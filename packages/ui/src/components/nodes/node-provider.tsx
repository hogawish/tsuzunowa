import { eq, useLiveQuery } from '@tanstack/react-db';
import { ReactNode, useContext } from 'react';

import { LocalNode } from '@colanode/client/types';
import {
  extractNodeRole,
  getIdType,
  IdType,
  type NodeRole,
} from '@colanode/core';
import { DeletedNotice } from '@colanode/ui/components/trash/deleted-notice';
import { SyncIndicator } from '@colanode/ui/components/ui/sync-indicator';
import { type Archive, useArchives } from '@colanode/ui/contexts/archives';
import { NodeContext, NodeContextValue } from '@colanode/ui/contexts/node';
import { useChatEnabled } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useFilesAhead } from '@colanode/ui/hooks/use-files-ahead';
import { useNodeAhead } from '@colanode/ui/hooks/use-node-ahead';
import { useRootsSyncing } from '@colanode/ui/hooks/use-roots-syncing';
import {
  useHandoffs,
  WHOLE_WORKSPACE,
} from '@colanode/ui/lib/library-handoff-state';

// Only this provider can attest to the workspace and chat policy under
// which the live ancestor was resolved. Shared pages replace the workspace
// context (including its node collection) even for the same user.
const source = Symbol('node source');
type ResolvedNode = NodeContextValue & {
  [source]?: {
    workspace: ReturnType<typeof useWorkspace>;
    chatEnabled: boolean;
  };
};

/**
 * Nobody writes to what is archived or on its way to another workspace,
 * whatever they may do otherwise.
 */
const resolveRole = (
  breadcrumb: LocalNode[],
  userId: string,
  groupRoles: Record<string, NodeRole> | undefined,
  isReadOnly: boolean
) => {
  const role = extractNodeRole(breadcrumb, userId, groupRoles);
  return role && isReadOnly ? 'viewer' : role;
};

const buildContextValue = (
  node: LocalNode,
  parentContext: NodeContextValue | null,
  userId: string,
  groupRoles: Record<string, NodeRole> | undefined,
  archives: ReadonlyMap<string, Archive>,
  handoffs: ReturnType<typeof useHandoffs>
): NodeContextValue | null => {
  const breadcrumb = parentContext
    ? [...parentContext.breadcrumb, node]
    : [node];
  const root = parentContext ? parentContext.root : node;
  const entry = archives.get(node.id);
  const archived =
    parentContext?.archived ??
    (entry && {
      id: node.id,
      name: ('name' in node && node.name) || 'Untitled',
      at: entry.at,
      by: entry.by,
    });
  const handoff =
    parentContext?.handoff ??
    handoffs.get(node.id) ??
    handoffs.get(WHOLE_WORKSPACE);
  const role = resolveRole(
    breadcrumb,
    userId,
    groupRoles,
    !!archived || !!handoff
  );

  if (!role) return null;

  return {
    node,
    breadcrumb,
    root,
    role,
    ...(archived && { archived }),
    ...(handoff && { handoff }),
  };
};

type NodeProviderProps = {
  nodeId: string;
  children: ReactNode;
  fallback?: ReactNode;
  /** Shown while the node is being read. Nothing is, if left out. */
  loading?: ReactNode;
  readError?: ReactNode;
};

/** A node that is not here can still be on its way, or be asked for. */
const useMissingNode = (userId: string, nodeId: string) => {
  const syncing = useRootsSyncing(userId);
  useNodeAhead(userId, nodeId, syncing);
  const isFile = getIdType(nodeId) === IdType.File;
  const file = useFilesAhead(userId, 'id', nodeId, isFile);
  // What is archived is not on this device either, until it is opened.
  const mayBeArchived = useArchives().size > 0 && !isFile;
  const archived = useFilesAhead(userId, 'node', nodeId, mayBeArchived);
  if (isFile && file === 'offline') return 'offline';
  if (syncing || (isFile && file !== 'none')) return 'coming';
  if (!mayBeArchived || archived === 'none') return 'gone';
  return archived === 'offline' ? 'offline' : 'coming';
};

// Subscribe only for missing embeds. A resolved permission denial goes
// straight to the fallback, even while another root is still syncing.
const MissingEmbed = ({
  userId,
  nodeId,
  loading,
  fallback,
}: {
  userId: string;
  nodeId: string;
  loading: ReactNode;
  fallback: ReactNode;
}) => (useMissingNode(userId, nodeId) === 'gone' ? fallback : loading);

const MissingNodeStatus = ({
  userId,
  nodeId,
}: {
  userId: string;
  nodeId: string;
}) => {
  const syncing = useRootsSyncing(userId);
  const missing = useMissingNode(userId, nodeId);
  if (missing === 'gone')
    return (
      <DeletedNotice key={nodeId} nodeId={nodeId}>
        <p role="status" className="p-6 text-sm text-muted-foreground">
          This content is unavailable. Your access may have changed or it may
          have been deleted.
        </p>
      </DeletedNotice>
    );
  return (
    <div className="p-6">
      <SyncIndicator
        kind="loading"
        message={
          syncing
            ? 'This content is not on this device. Workspace sync is pending.'
            : missing === 'offline'
              ? 'This content is not on this device yet. It will open once you are connected.'
              : 'Loading…'
        }
      />
    </div>
  );
};

/**
 * Reuse a node the surrounding context has already resolved.
 *
 * A page carries its own context, and every database embedded in that page
 * asks for the page again, and then for the space above it, before it can
 * show a single row. On a page holding sixteen embedded tables that is
 * thirty-two reads of two nodes already in hand, each waiting its turn on the
 * one worker that also has to read the rows.
 */
export const NodeProvider = (props: NodeProviderProps) => {
  const workspace = useWorkspace();
  const chatEnabled = useChatEnabled();
  const context: ResolvedNode | null = useContext(NodeContext);
  const origin = context?.[source];
  const ancestor =
    origin?.workspace === workspace && origin.chatEnabled === chatEnabled
      ? context
      : null;
  if (
    ancestor &&
    ancestor.node.id === props.nodeId &&
    resolveRole(
      ancestor.breadcrumb,
      workspace.userId,
      workspace.groupRoles,
      !!ancestor.archived || !!ancestor.handoff
    ) === ancestor.role
  ) {
    return (
      <NodeContext.Provider value={ancestor}>
        {props.children}
      </NodeContext.Provider>
    );
  }

  return <NodeLookup {...props} ancestor={ancestor} />;
};

const NodeLookup = ({
  nodeId,
  children,
  fallback,
  loading,
  readError,
  ancestor,
}: NodeProviderProps & { ancestor: NodeContextValue | null }) => {
  const workspace = useWorkspace();
  const chatEnabled = useChatEnabled();
  const archives = useArchives();
  const handoffs = useHandoffs();

  const nodeQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.id, nodeId))
        .findOne(),
    [
      workspace.accountId,
      workspace.workspaceId,
      workspace.userId,
      workspace.collections.nodes,
      nodeId,
    ]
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

  if (nodeQuery.isError && readError !== undefined) return readError;

  if (nodeQuery.isLoading) {
    return loading ?? null;
  }

  if (!node) {
    if (loading !== undefined && fallback !== undefined)
      return (
        <MissingEmbed
          userId={workspace.userId}
          nodeId={nodeId}
          loading={loading}
          fallback={fallback}
        />
      );
    return (
      fallback ?? (
        <MissingNodeStatus userId={workspace.userId} nodeId={nodeId} />
      )
    );
  }

  const renderNode = (parentContext: NodeContextValue | null) => {
    const value: ResolvedNode | null = buildContextValue(
      node,
      parentContext,
      workspace.userId,
      workspace.groupRoles,
      archives,
      handoffs
    );
    if (!value) {
      if (fallback !== undefined) return fallback;
      return (
        <p role="status" className="p-6 text-sm text-muted-foreground">
          You no longer have access to this content.
        </p>
      );
    }
    value[source] = { workspace, chatEnabled };
    return (
      <NodeContext.Provider value={value}>{children}</NodeContext.Provider>
    );
  };

  if (node.parentId) {
    // The parent is already resolved whenever this node sits inside it, which
    // is how an embedded database reaches the page it is written on.
    if (ancestor && ancestor.node.id === node.parentId) {
      return renderNode(ancestor);
    }

    return (
      <NodeProvider
        nodeId={node.parentId}
        fallback={fallback}
        loading={loading}
        readError={readError}
      >
        <NodeContext.Consumer>{renderNode}</NodeContext.Consumer>
      </NodeProvider>
    );
  }

  return renderNode(null);
};
