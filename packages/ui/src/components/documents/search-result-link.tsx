import type { ReactNode } from 'react';

import { Link } from '@colanode/ui/components/ui/link';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export interface SearchResultTarget {
  id: string;
  kind: 'page' | 'database' | 'record';
  // Whether only a page share opens it, and then through which page.
  mode: 'normal' | 'shared';
  pageId: string | null;
  databaseId: string | null;
}

export const SearchResultLink = ({
  target,
  className,
  onOpen,
  children,
}: {
  target: SearchResultTarget;
  className: string;
  onOpen: () => void;
  children: ReactNode;
}) => {
  const { userId, workspaceId } = useWorkspace();
  const props = { className, onClick: onOpen };
  if (target.mode === 'normal')
    return (
      <Link
        {...props}
        to="/workspace/$userId/$nodeId"
        params={{ userId, nodeId: target.id }}
        mask={{
          to: '/$workspaceId/$nodeId',
          params: { workspaceId, nodeId: target.id },
        }}
      >
        {children}
      </Link>
    );
  if (target.kind === 'page')
    return (
      <Link
        {...props}
        to="/workspace/$userId/shared/$pageId"
        params={{ userId, pageId: target.id }}
        mask={{
          to: '/$workspaceId/shared/$pageId',
          params: { workspaceId, pageId: target.id },
        }}
      >
        {children}
      </Link>
    );
  const { pageId } = target;
  const databaseId = target.kind === 'database' ? target.id : target.databaseId;
  if (!pageId || !databaseId) return null;
  const search = target.kind === 'record' ? { record: target.id } : {};
  return (
    <Link
      {...props}
      to="/workspace/$userId/shared/$pageId/database/$databaseId"
      params={{ userId, pageId, databaseId }}
      search={search}
      mask={{
        to: '/$workspaceId/shared/$pageId/database/$databaseId',
        params: { workspaceId, pageId, databaseId },
        search,
      }}
    >
      {children}
    </Link>
  );
};
