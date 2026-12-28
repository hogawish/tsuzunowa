import { eq, useLiveQuery } from '@tanstack/react-db';
import { ChevronRight, EyeOff, Pin } from 'lucide-react';
import { useMemo } from 'react';

import { LocalSpaceNode } from '@colanode/client/types';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { SidebarChildList } from '@colanode/ui/components/layouts/sidebars/sidebar-child-list';
import {
  SidebarDropMark,
  useDragHold,
  useSidebarDrop,
} from '@colanode/ui/components/layouts/sidebars/sidebar-drag';
import { SpacePageReferenceLinks } from '@colanode/ui/components/spaces/space-page-references';
import { SpaceSidebarDropdown } from '@colanode/ui/components/spaces/space-sidebar-dropdown';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@colanode/ui/components/ui/collapsible';
import { SyncIndicator } from '@colanode/ui/components/ui/sync-indicator';
import { useBranchOpen } from '@colanode/ui/contexts/active-node-path';
import { useApp } from '@colanode/ui/contexts/app';
import {
  SidebarVisibilityContext,
  useSpaceSidebarVisibility,
} from '@colanode/ui/contexts/sidebar-visibility';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { sortSpaceChildren } from '@colanode/ui/lib/spaces';
import { cn } from '@colanode/ui/lib/utils';

interface SpaceSidebarItemProps {
  space: LocalSpaceNode;
  /** What the space holds is still being read for the first time. */
  arriving?: boolean;
  pinned?: boolean;
  onTogglePin?: () => void;
  hidden?: boolean;
  onToggleHidden?: () => void;
  onOpenReference?: () => void;
}

export const SpaceSidebarItem = ({
  space,
  arriving,
  pinned,
  onTogglePin,
  hidden,
  onToggleHidden,
  onOpenReference,
}: SpaceSidebarItemProps) => {
  const workspace = useWorkspace();
  const app = useApp();
  const visibility = useSpaceSidebarVisibility(space);
  const [open, setOpen] = useBranchOpen(space.id, true);

  const openWhenHeld = useDragHold(() => setOpen(true), !open);
  const { over, handlers } = useSidebarDrop((_, dragged) =>
    dragged.parentId === space.id
      ? null
      : { at: 'inside', parentId: space.id, after: 'last' }
  );

  const nodeChildrenGetQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.parentId, space.id)),
    [workspace.userId, space.id]
  );

  const children = useMemo(
    () =>
      sortSpaceChildren(space, nodeChildrenGetQuery.data).filter((child) =>
        visibility.isVisible(child.id)
      ),
    [space, nodeChildrenGetQuery.data, visibility]
  );

  return (
    <SidebarVisibilityContext.Provider value={visibility}>
      <Collapsible
        key={space.id}
        open={open}
        onOpenChange={setOpen}
        className="group/sidebar-space"
      >
        <div className="relative" {...handlers}>
          <SidebarDropMark over={over} />
          <div
            {...openWhenHeld}
            className="sidebar-row group/space-row text-sm flex h-7 items-center gap-2 overflow-hidden rounded-md px-2 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground cursor-pointer"
          >
            <CollapsibleTrigger asChild>
              <button className="flex items-center gap-2 overflow-hidden rounded-md text-left text-sm flex-1 cursor-pointer">
                <Avatar
                  id={space.id}
                  avatar={space.avatar}
                  name={space.name}
                  className={cn(
                    'size-4 shrink-0',
                    open ? 'group-hover/space-row:hidden' : 'hidden'
                  )}
                />
                <ChevronRight
                  className={cn(
                    'size-4 cursor-pointer rounded transition-transform duration-200 hover:bg-sidebar-accent/50',
                    open && 'hidden rotate-90 group-hover/space-row:block'
                  )}
                />
                <span className="truncate">{space.name}</span>
                {pinned && (
                  <Pin aria-label="Pinned" className="size-3 shrink-0" />
                )}
                {hidden && (
                  <EyeOff
                    aria-label="Hidden"
                    className="size-3 shrink-0 text-muted-foreground"
                  />
                )}
              </button>
            </CollapsibleTrigger>
            {(arriving || (open && nodeChildrenGetQuery.isLoading)) && (
              <SyncIndicator
                kind="loading"
                message="Loading space contents…"
                compact
              />
            )}
            <SpaceSidebarDropdown
              space={space}
              pinned={pinned}
              onTogglePin={onTogglePin}
              hidden={hidden}
              onToggleHidden={onToggleHidden}
            />
          </div>
        </div>
        <CollapsibleContent>
          <SidebarChildList
            nodes={children}
            footer={
              app.type === 'web' && (
                <SpacePageReferenceLinks
                  space={space}
                  onOpen={onOpenReference}
                />
              )
            }
          />
        </CollapsibleContent>
      </Collapsible>
    </SidebarVisibilityContext.Provider>
  );
};
