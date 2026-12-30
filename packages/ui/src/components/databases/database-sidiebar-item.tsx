import { eq, useLiveQuery } from '@tanstack/react-db';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';

import {
  LocalDatabaseNode,
  LocalDatabaseViewNode,
} from '@colanode/client/types';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { SidebarChildList } from '@colanode/ui/components/layouts/sidebars/sidebar-child-list';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@colanode/ui/components/ui/collapsible';
import { Link } from '@colanode/ui/components/ui/link';
import { SyncIndicator } from '@colanode/ui/components/ui/sync-indicator';
import { useActiveNodePath } from '@colanode/ui/contexts/active-node-path';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { cn } from '@colanode/ui/lib/utils';
import { sortViews } from '@colanode/ui/lib/view-order';

interface DatabaseSidebarItemProps {
  database: LocalDatabaseNode;
}

export const DatabaseSidebarItem = ({ database }: DatabaseSidebarItemProps) => {
  const workspace = useWorkspace();
  const [open, setOpen] = useState(false);
  const { currentId } = useActiveNodePath();

  const viewsQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.parentId, database.id))
        .where(({ nodes }) => eq(nodes.type, 'database_view'))
        .orderBy(
          ({ nodes }) => (nodes as unknown as LocalDatabaseViewNode).index,
          'asc'
        ),
    [workspace.userId, database.id]
  );

  // Views marked inline exist for one embedded block on one page. They are
  // not views of the database, so they are left out here as in the tab row.
  const views = sortViews(
    ((viewsQuery.data ?? []) as LocalDatabaseViewNode[]).filter(
      (view) => !view.inline
    )
  );
  const hasViews = views.length > 0;

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full">
      <Link
        from="/workspace/$userId"
        to="$nodeId"
        params={{ nodeId: database.id }}
      >
        {({ isActive }) => (
          <div
            className={cn(
              'group/database-row sidebar-row text-sm flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground cursor-pointer',
              // Also for a row opened from it, which has no line of its own.
              (isActive || currentId === database.id) &&
                'sidebar-current bg-sidebar-accent text-sidebar-accent-foreground font-medium'
            )}
          >
            {viewsQuery.isLoading || hasViews ? (
              <CollapsibleTrigger asChild>
                <button
                  aria-label={`${open ? 'Collapse' : 'Expand'} ${database.name ?? 'Unnamed'}`}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setOpen(!open);
                  }}
                  // Easier to hit than the arrow alone. Beside it, the database opens.
                  className="-m-1 flex cursor-pointer items-center rounded-sm p-1 hover:bg-sidebar-border"
                >
                  <Avatar
                    id={database.id}
                    avatar={database.avatar}
                    name={database.name}
                    className={cn(
                      'size-4 shrink-0',
                      open ? 'group-hover/database-row:hidden' : 'hidden'
                    )}
                  />
                  <ChevronRight
                    className={cn(
                      'size-4 shrink-0 transition-transform',
                      open && 'hidden rotate-90 group-hover/database-row:block'
                    )}
                  />
                </button>
              </CollapsibleTrigger>
            ) : (
              <Avatar
                id={database.id}
                avatar={database.avatar}
                name={database.name}
                className="size-4"
              />
            )}
            <span className="line-clamp-1 w-full grow text-left">
              {database.name ?? 'Unnamed'}
            </span>
            {open && viewsQuery.isLoading && (
              <SyncIndicator
                kind="loading"
                message="Loading database views…"
                compact
              />
            )}
          </div>
        )}
      </Link>
      {hasViews && (
        <CollapsibleContent>
          <SidebarChildList nodes={views} />
        </CollapsibleContent>
      )}
    </Collapsible>
  );
};
