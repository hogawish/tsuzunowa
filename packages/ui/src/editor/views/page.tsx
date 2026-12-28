// Modified in the Tsuzunowa fork.
import { eq, useLiveQuery } from '@tanstack/react-db';
import { type NodeViewProps } from '@tiptap/core';
import { NodeViewWrapper } from '@tiptap/react';

import { LocalPageNode } from '@colanode/client/types';
import { PageLinkContent } from '@colanode/ui/components/pages/page-link-content';
import { Link } from '@colanode/ui/components/ui/link';
import { useArchives } from '@colanode/ui/contexts/archives';
import { usePageLinkPreference } from '@colanode/ui/contexts/page-link-preference';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { dragBlockByLink } from '@colanode/ui/editor/drag-block';
import { useFilesAhead } from '@colanode/ui/hooks/use-files-ahead';
import { useIsArchived } from '@colanode/ui/hooks/use-is-archived';

export const PageNodeView = ({ node, editor, getPos }: NodeViewProps) => {
  const workspace = useWorkspace();
  const { openInNewTab } = usePageLinkPreference();

  const id = node.attrs.id;

  if (!id) {
    return null;
  }

  const pageGetQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.id, id))
        .findOne(),
    [workspace.userId, id]
  );

  const archives = useArchives();
  useFilesAhead(
    workspace.userId,
    'node',
    id,
    archives.size > 0 && !pageGetQuery.isLoading && !pageGetQuery.data
  );

  const isArchived = useIsArchived(pageGetQuery.data?.id);

  if (
    pageGetQuery.isLoading ||
    !pageGetQuery.data ||
    pageGetQuery.data.type !== 'page'
  ) {
    return null;
  }

  const page = pageGetQuery.data as LocalPageNode | undefined;
  if (!page) {
    return null;
  }

  const name = page.name ?? 'Unnamed';
  const avatar = page.avatar;

  return (
    <NodeViewWrapper data-id={node.attrs.id}>
      <Link
        from="/workspace/$userId"
        to="$nodeId"
        params={{ nodeId: id }}
        onDragStart={dragBlockByLink(editor, getPos)}
        target={openInNewTab ? '_blank' : undefined}
        rel={openInNewTab ? 'noopener noreferrer' : undefined}
      >
        <PageLinkContent
          id={id}
          name={isArchived ? `${name} (archived)` : name}
          avatar={avatar}
        />
      </Link>
    </NodeViewWrapper>
  );
};
