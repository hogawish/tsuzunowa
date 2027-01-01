// Modified in the Tsuzunowa fork.
import {
  useQuery as useAsyncQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronRight, Database, FileText, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { SharedPage } from '@colanode/client/mutations';
import { SidebarHeader } from '@colanode/ui/components/layouts/sidebars/sidebar-header';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { isRefused } from '@colanode/ui/lib/shared-page-save';
import { cn } from '@colanode/ui/lib/utils';

const rowClass =
  'sidebar-row flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-sidebar-foreground hover:bg-sidebar-accent';

/** The pages listed so far stay on any other failure. */
class RefusedError extends Error {}

const SharedPageBranch = ({
  page,
  path,
}: {
  page: SharedPage['pages'][number];
  path?: string;
}) => {
  const { userId, workspaceId } = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const children = useAsyncQuery({
    queryKey: ['shared-page-children', userId, page.id],
    enabled: expanded,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.partialSync ? 15_000 : false,
    queryFn: async () => {
      const result = await window.colanode.executeMutation({
        type: 'page.share',
        action: 'read',
        pageId: page.id,
        userId,
      });
      if (!result.success || result.output.action !== 'read') {
        if (isRefused(result)) throw new RefusedError();
        throw new Error('Could not load child pages.');
      }
      return {
        partialSync: result.output.page.partialSync,
        pages: result.output.page.pages,
        folderPaths: result.output.page.folderPaths,
        databases: result.output.page.databases ?? [],
      };
    },
  });
  const empty =
    children.isSuccess &&
    !children.data.pages.length &&
    !children.data.databases.length;

  return (
    <li>
      <div className="flex min-w-0 items-center">
        {empty ? (
          <span className="w-5 shrink-0" />
        ) : (
          <button
            type="button"
            className="grid size-5 shrink-0 place-items-center rounded-sm hover:bg-sidebar-accent"
            aria-label={`${expanded ? 'Collapse' : 'Expand'} ${page.name}`}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronRight className={cn('size-4', expanded && 'rotate-90')} />
          </button>
        )}
        <Link
          className={cn(rowClass, 'flex-1')}
          activeOptions={{ exact: true }}
          activeProps={{ className: 'sidebar-current bg-sidebar-accent' }}
          to="/workspace/$userId/shared/$pageId"
          params={{ userId, pageId: page.id }}
          mask={{
            to: '/$workspaceId/shared/$pageId',
            params: { workspaceId, pageId: page.id },
          }}
          title={path ? [path, page.name].join(' › ') : page.name}
        >
          <FileText className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">
            {path && (
              <>
                <span className="block truncate text-xs text-muted-foreground">
                  {path}
                </span>{' '}
              </>
            )}
            {page.name}
          </span>
        </Link>
      </div>
      {expanded &&
        !empty &&
        (children.isPending ? (
          <p role="status" className="pl-6 text-xs text-muted-foreground">
            Loading…
          </p>
        ) : children.isError &&
          (!children.data || children.error instanceof RefusedError) ? (
          <button
            type="button"
            className="pl-6 text-xs text-muted-foreground underline"
            onClick={() => void children.refetch()}
          >
            Retry loading children
          </button>
        ) : (
          <ul className="flex min-w-0 flex-col gap-0.5 pl-3">
            {children.data?.pages.map((child) => (
              <SharedPageBranch
                key={child.id}
                page={child}
                path={children.data.folderPaths?.[child.id]
                  ?.map((folder) => folder.name || 'Untitled')
                  .join(' › ')}
              />
            ))}
            {children.data?.databases.map((database) => (
              <li key={database.id} className="pl-5">
                <Link
                  className={rowClass}
                  activeProps={{
                    className: 'sidebar-current bg-sidebar-accent',
                  }}
                  to="/workspace/$userId/shared/$pageId/database/$databaseId"
                  params={{ userId, pageId: page.id, databaseId: database.id }}
                  mask={{
                    to: '/$workspaceId/shared/$pageId/database/$databaseId',
                    params: {
                      workspaceId,
                      pageId: page.id,
                      databaseId: database.id,
                    },
                  }}
                  title={database.name}
                >
                  <Database className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">
                    {database.name}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ))}
    </li>
  );
};

export const SidebarSharedPages = () => {
  const { userId } = useWorkspace();
  const queryClient = useQueryClient();
  const query = useQuery(
    { type: 'shared.pages.list', userId },
    { retry: false, refetchOnWindowFocus: true }
  );
  const { refetch } = query;
  const canEnd = !!query.data?.some((page) => page.partialSync);

  // A share that has ended leaves the list without a reload.
  useEffect(() => {
    if (!canEnd || !window.eventBus) return;
    const subscription = window.eventBus.subscribe((event) => {
      if (
        event.type !== 'workspace.updated' ||
        event.workspace.userId !== userId
      )
        return;
      void refetch();
      void queryClient.invalidateQueries({
        queryKey: ['shared-page-children', userId],
      });
    });
    return () => window.eventBus.unsubscribe(subscription);
  }, [canEnd, refetch, queryClient, userId]);

  return (
    <section className="mt-2 border-t border-sidebar-border pb-2">
      <SidebarHeader
        title="Shared with me"
        actions={
          <button
            type="button"
            className="rounded p-1 hover:bg-sidebar-accent focus-visible:outline-ring"
            aria-label="Refresh shared pages"
            title="Refresh shared pages"
            disabled={query.isFetching}
            onClick={() => {
              void query.refetch();
              void queryClient.invalidateQueries({
                queryKey: ['shared-page-children', userId],
              });
            }}
          >
            <RefreshCw
              className={cn('size-4', query.isFetching && 'animate-spin')}
            />
          </button>
        }
      />
      {query.isPending ? (
        <p className="px-2 text-xs text-muted-foreground">
          Loading shared pages…
        </p>
      ) : query.isError && !query.data ? (
        <p className="px-2 text-xs text-muted-foreground">
          Could not load shared pages.
        </p>
      ) : query.data?.length ? (
        <ul className="flex min-w-0 flex-col gap-0.5">
          {query.data.map((page) => (
            <SharedPageBranch key={page.id} page={page} />
          ))}
        </ul>
      ) : (
        <p className="px-2 text-xs text-muted-foreground">
          No shared pages yet.
        </p>
      )}
    </section>
  );
};
