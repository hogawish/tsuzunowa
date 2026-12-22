import { eq, useLiveQuery } from '@tanstack/react-db';

import { LocalDatabaseViewNode } from '@colanode/client/types';
import { View } from '@colanode/ui/components/databases/view';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { useDatabase } from '@colanode/ui/contexts/database';
import { DatabaseViewsContext } from '@colanode/ui/contexts/database-views';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

interface DatabaseViewsProps {
  inline?: boolean;
  instanceId?: string;
  initialViewId?: string;
}

export const DatabaseViews = ({
  inline = false,
  instanceId,
  initialViewId,
}: DatabaseViewsProps) => {
  const workspace = useWorkspace();
  const database = useDatabase();

  const [activeViewId, setActiveViewId] = useMetadata<string>(
    workspace.userId,
    `${instanceId ?? database.id}.activeViewId`
  );

  const databaseViewListQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'database_view'))
        .where(({ nodes }) => eq(nodes.parentId, database.id))
        .orderBy(
          ({ nodes }) => (nodes as unknown as LocalDatabaseViewNode).index,
          'asc'
        ),
    [workspace.userId, database.id]
  );

  const views = databaseViewListQuery.data.map(
    (node) => node as LocalDatabaseViewNode
  );
  // A view marked inline belongs to one embedded block on one page, which
  // names it through initialViewId. It is resolved from the whole list, so
  // the embed still shows exactly what it showed before.
  const reachable = (view: LocalDatabaseViewNode) =>
    !view.inline || view.id === initialViewId;
  const tabViews = views.filter(reachable);
  const activeView =
    tabViews.find((view) => view.id === activeViewId) ??
    tabViews.find((view) => view.id === initialViewId) ??
    tabViews[0];

  return (
    <DatabaseViewsContext.Provider
      value={{
        views: tabViews,
        activeViewId: activeView?.id ?? '',
        onActiveViewChange: setActiveViewId,
        inline,
      }}
    >
      {activeView ? (
        <View
          key={JSON.stringify([workspace.userId, database.id, activeView.id])}
          view={activeView}
        />
      ) : !databaseViewListQuery.isLoading ? (
        <div className="flex items-center border-b">
          <ViewTabs />
        </div>
      ) : null}
    </DatabaseViewsContext.Provider>
  );
};
