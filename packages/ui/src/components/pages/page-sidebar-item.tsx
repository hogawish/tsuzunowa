import { eq, inArray, useLiveQuery } from '@tanstack/react-db';
import { ChevronRight } from 'lucide-react';
import { useContext, useMemo } from 'react';

import {
  LocalFolderNode,
  LocalNode,
  LocalPageNode,
} from '@colanode/client/types';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { SidebarChildList } from '@colanode/ui/components/layouts/sidebars/sidebar-child-list';
import { useDragHold } from '@colanode/ui/components/layouts/sidebars/sidebar-drag';
import { SidebarPathContext } from '@colanode/ui/components/layouts/sidebars/sidebar-role';
import { useSidebarSpace } from '@colanode/ui/components/layouts/sidebars/use-sidebar-space';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@colanode/ui/components/ui/collapsible';
import { Link } from '@colanode/ui/components/ui/link';
import { SyncIndicator } from '@colanode/ui/components/ui/sync-indicator';
import {
  useActiveNodePath,
  useBranchOpen,
} from '@colanode/ui/contexts/active-node-path';
import { ActivePageSyncIndicator } from '@colanode/ui/contexts/active-page-sync';
import { useSidebarVisibility } from '@colanode/ui/contexts/sidebar-visibility';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { folderItemTypes, sortSpaceChildren } from '@colanode/ui/lib/spaces';
import { cn } from '@colanode/ui/lib/utils';

interface PageSidebarItemProps {
  /** A folder has a row like that of a page. */
  page: LocalPageNode | LocalFolderNode;
}

const isPageChild = (node: LocalNode) =>
  folderItemTypes.some((type) => type === node.type);

export const PageSidebarItem = ({ page }: PageSidebarItemProps) => {
  const workspace = useWorkspace();
  const visibility = useSidebarVisibility();
  const [open, setOpen] = useBranchOpen(page.id, false);
  const openWhenHeld = useDragHold(() => setOpen(true), !open);
  const { currentId } = useActiveNodePath();
  const space = useSidebarSpace(page.rootId);
  const above = useContext(SidebarPathContext);
  const path = useMemo(() => [...above, page], [above, page]);

  // A folder can hold thousands of files, which have no row here.
  const isFolder = page.type === 'folder';
  const childrenQuery = useLiveQuery(
    (q) => {
      const children = q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.parentId, page.id));
      return (
        isFolder
          ? children.where(({ nodes }) =>
              inArray(nodes.type, [...folderItemTypes])
            )
          : children
      ).orderBy(({ nodes }) => nodes.id, 'asc');
    },
    [workspace.userId, page.id, isFolder]
  );

  const hasChildren = childrenQuery.data.some(
    (child) => isPageChild(child) && (visibility?.isVisible(child.id) ?? true)
  );
  const { children, siblings } = useMemo(() => {
    if (!open) return { children: [], siblings: [] };

    const all = childrenQuery.data;
    const pageChildren = all.filter(isPageChild);
    const orderedVisible = (nodes: LocalNode[]) =>
      (space ? sortSpaceChildren(space, nodes) : nodes).filter(
        (node) => visibility?.isVisible(node.id) ?? true
      );
    const children = orderedVisible(pageChildren);
    // Reordering has always included all siblings, even types omitted here.
    const siblings =
      pageChildren.length === all.length ? children : orderedVisible(all);
    return { children, siblings };
  }, [open, childrenQuery.data, space, visibility]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full">
      <Link
        from="/workspace/$userId"
        to="$nodeId"
        params={{ nodeId: page.id }}
        aria-label={page.name ?? 'Unnamed'}
      >
        {({ isActive }) => (
          <div
            {...openWhenHeld}
            className={cn(
              'group/page-row sidebar-row text-sm flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground cursor-pointer',
              (isActive || currentId === page.id) &&
                'sidebar-current bg-sidebar-accent text-sidebar-accent-foreground font-medium'
            )}
          >
            {/* Styled from this row's own state. Rows lie inside one another,
                and a group-data-[state] class also follows the rows above. */}
            {childrenQuery.isLoading || hasChildren ? (
              <CollapsibleTrigger asChild>
                <button
                  aria-label={`${open ? 'Collapse' : 'Expand'} ${page.name ?? 'Unnamed'}`}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setOpen(!open);
                  }}
                  // Easier to hit than the arrow alone. Beside it, the page opens.
                  className="-m-1 flex cursor-pointer items-center rounded-sm p-1 hover:bg-sidebar-border"
                >
                  <Avatar
                    id={page.id}
                    avatar={page.avatar}
                    name={page.name}
                    className={cn(
                      'size-4 shrink-0',
                      open ? 'group-hover/page-row:hidden' : 'hidden'
                    )}
                  />
                  <ChevronRight
                    className={cn(
                      'size-4 shrink-0 transition-transform',
                      open && 'hidden rotate-90 group-hover/page-row:block'
                    )}
                  />
                </button>
              </CollapsibleTrigger>
            ) : (
              <Avatar
                id={page.id}
                avatar={page.avatar}
                name={page.name}
                className="size-4 shrink-0"
              />
            )}
            <span className="line-clamp-1 w-full grow text-left">
              {page.name ?? 'Unnamed'}
            </span>
            {open && childrenQuery.isLoading && (
              <SyncIndicator
                kind="loading"
                message="Loading child pages…"
                compact
              />
            )}
            {isActive && !isFolder && (
              <ActivePageSyncIndicator pageId={page.id} />
            )}
          </div>
        )}
      </Link>
      {hasChildren && (
        <CollapsibleContent>
          {open && (
            <SidebarPathContext.Provider value={path}>
              <SidebarChildList nodes={children} siblings={siblings} />
            </SidebarPathContext.Provider>
          )}
        </CollapsibleContent>
      )}
    </Collapsible>
  );
};
