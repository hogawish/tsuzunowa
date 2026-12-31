import { Outlet } from '@tanstack/react-router';
import { useEffect } from 'react';

import { hasNodeRole } from '@colanode/core';
import { ChannelContainer } from '@colanode/ui/components/channels/channel-container';
import { ChatContainer } from '@colanode/ui/components/chats/chat-container';
import { DatabaseContainer } from '@colanode/ui/components/databases/database-container';
import { FileContainer } from '@colanode/ui/components/files/file-container';
import { FolderContainer } from '@colanode/ui/components/folders/folder-container';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { LibraryHandoffNotice } from '@colanode/ui/components/libraries/library-handoffs';
import { MessageContainer } from '@colanode/ui/components/messages/message-container';
import { ArchivedNotice } from '@colanode/ui/components/nodes/archived-notice';
import { HistoryDialog } from '@colanode/ui/components/nodes/history-dialog';
import { NodeBreadcrumb } from '@colanode/ui/components/nodes/node-breadcrumb';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { NodeSettings } from '@colanode/ui/components/nodes/node-settings';
import { PageContainer } from '@colanode/ui/components/pages/page-container';
import { PageExportProvider } from '@colanode/ui/components/pages/page-export';
import { RecordContainer } from '@colanode/ui/components/records/record-container';
import { ContentReviewDialog } from '@colanode/ui/components/reviews/content-review-dialog';
import { SpaceContainer } from '@colanode/ui/components/spaces/space-container';
import { usePublishNodePath } from '@colanode/ui/contexts/active-node-path';
import { ContainerType } from '@colanode/ui/contexts/container';
import { useNode } from '@colanode/ui/contexts/node';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useNodeRadar } from '@colanode/ui/hooks/use-node-radar';

interface NodeContainerProps {
  type: ContainerType;
  nodeId: string;
  onFullscreen?: () => void;
}
interface NodeContentProps {
  type: ContainerType;
  onFullscreen?: () => void;
}

const NodeContent = ({ type, onFullscreen }: NodeContentProps) => {
  const data = useNode();
  const { userId } = useWorkspace();
  const hasServer = useHasServer();
  const { id, rootId, type: nodeType } = data.node;
  useEffect(() => {
    window.colanode?.recordNodeVisit?.({
      userId,
      rootId,
      pageId: nodeType === 'page' ? id : undefined,
    });
  }, [id, rootId, nodeType, userId]);
  useNodeRadar(data.node);
  usePublishNodePath(data.breadcrumb, type === 'full');

  return (
    <Container
      type={type}
      startsAtEnd={nodeType === 'channel' || nodeType === 'chat'}
      breadcrumb={<NodeBreadcrumb nodes={data.breadcrumb} />}
      actions={
        <div className="flex items-center gap-2">
          {hasServer &&
            (data.node.type === 'page' || data.node.type === 'record') &&
            !data.node.publicationId &&
            hasNodeRole(data.role, 'editor') && (
              <ContentReviewDialog nodeId={id} rootId={rootId} />
            )}
          {hasServer &&
            (data.node.type === 'page' || data.node.type === 'record') &&
            !data.node.publicationId &&
            (hasNodeRole(data.role, 'editor') ||
              (data.node.type === 'record' &&
                !data.archived &&
                data.node.createdBy === userId)) && (
              <HistoryDialog key={id} node={data.node} role={data.role} />
            )}
          <NodeSettings
            node={data.node}
            role={
              'publicationId' in data.node && data.node.publicationId
                ? 'viewer'
                : data.role
            }
          />
        </div>
      }
      onFullscreen={onFullscreen}
    >
      {'publicationId' in data.node && data.node.publicationId && (
        <p className="mb-4 rounded border p-2 text-sm text-muted-foreground">
          Published version · read-only
        </p>
      )}
      {data.archived && <ArchivedNotice data={data} archived={data.archived} />}
      {data.handoff && <LibraryHandoffNotice handoff={data.handoff} />}
      {data.node.type === 'space' && (
        <SpaceContainer space={data.node} role={data.role} />
      )}
      {data.node.type === 'channel' && (
        <ChannelContainer channel={data.node} role={data.role} />
      )}
      {data.node.type === 'page' && (
        <PageContainer page={data.node} role={data.role} />
      )}
      {data.node.type === 'database' && (
        <DatabaseContainer database={data.node} role={data.role} />
      )}
      {data.node.type === 'record' && (
        <RecordContainer record={data.node} role={data.role} />
      )}
      {data.node.type === 'chat' && (
        <ChatContainer node={data.node} role={data.role} />
      )}
      {data.node.type === 'folder' && (
        <FolderContainer folder={data.node} role={data.role} />
      )}
      {data.node.type === 'message' && (
        <MessageContainer message={data.node} role={data.role} />
      )}
      {data.node.type === 'file' && <FileContainer file={data.node} />}
    </Container>
  );
};

export const NodeContainer = ({
  type,
  nodeId,
  onFullscreen,
}: NodeContainerProps) => {
  return (
    <>
      <NodeProvider nodeId={nodeId}>
        <PageExportProvider key={nodeId}>
          <NodeContent type={type} onFullscreen={onFullscreen} />
        </PageExportProvider>
      </NodeProvider>
      <Outlet />
    </>
  );
};
