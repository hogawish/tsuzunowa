import { eq, inArray, useLiveQuery } from '@tanstack/react-db';
import { useEffect, useState } from 'react';

import { LocalDatabaseViewNode } from '@colanode/client/types';
import { DatabaseFrame } from '@colanode/ui/components/databases/database-frame';
import { View } from '@colanode/ui/components/databases/view';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { useDatabase } from '@colanode/ui/contexts/database';
import { DatabaseViewsContext } from '@colanode/ui/contexts/database-views';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDatabaseSyncing } from '@colanode/ui/hooks/use-database-syncing';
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

  const nodes = workspace.collections.nodes;
  const syncing = useDatabaseSyncing();

  // A view marked inline belongs to one embedded block on one page, which
  // names it through initialViewId.
  const reachable = (view: LocalDatabaseViewNode) =>
    !view.inline || view.id === initialViewId;

  // An embed usually names the view it shows, and a database remembers the
  // last tab this device opened. Read those by ID first: a database can hold
  // hundreds of views, and the rows need not wait for all of their tabs.
  const namedIds = [activeViewId, initialViewId].filter(
    (id): id is string => !!id
  );
  const namedQuery = useLiveQuery(
    (q) =>
      namedIds.length === 0
        ? undefined
        : q
            .from({ nodes })
            .where(({ nodes }) => eq(nodes.type, 'database_view'))
            .where(({ nodes }) => eq(nodes.parentId, database.id))
            .where(({ nodes }) => inArray(nodes.id, namedIds)),
    [workspace.userId, nodes, database.id, namedIds.join()]
  );
  const namedViews = (namedQuery.data ?? [])
    .map((node) => node as LocalDatabaseViewNode)
    .filter(reachable);
  // The remembered tab wins over the embed's own view, so the latter is only
  // settled on once the former is known to be gone.
  const namedView =
    namedViews.find((view) => view.id === activeViewId) ??
    (namedQuery.isLoading
      ? undefined
      : namedViews.find((view) => view.id === initialViewId));

  // Asked for in an effect, which runs after the view below has asked for its
  // rows. Reads are answered in order, so the rows come first.
  const [listStarted, setListStarted] = useState(false);
  const hasNamedView = !!namedView;
  const listEnabled = listStarted || (!hasNamedView && !namedQuery.isLoading);
  useEffect(() => {
    // Once requested, the list stays subscribed while a new tab ID loads.
    if (hasNamedView || listEnabled) setListStarted(true);
  }, [hasNamedView, listEnabled]);

  const listQuery = useLiveQuery(
    (q) =>
      !listEnabled
        ? undefined
        : q
            .from({ nodes })
            .where(({ nodes }) => eq(nodes.type, 'database_view'))
            .where(({ nodes }) => eq(nodes.parentId, database.id))
            .orderBy(
              ({ nodes }) => (nodes as unknown as LocalDatabaseViewNode).index,
              'asc'
            ),
    [workspace.userId, nodes, database.id, listEnabled]
  );
  // Until the read ends the list may hold only the views read by ID above, and
  // the first of those is not the first of the database.
  const listLoaded = listEnabled && !listQuery.isLoading;

  const listedViews = (listQuery.data ?? [])
    .map((node) => node as LocalDatabaseViewNode)
    .filter(reachable);
  const activeView = listLoaded
    ? (listedViews.find((view) => view.id === activeViewId) ??
      listedViews.find((view) => view.id === initialViewId) ??
      listedViews[0])
    : namedView;
  const tabViews = listLoaded ? listedViews : activeView ? [activeView] : [];

  return (
    <DatabaseViewsContext.Provider
      value={{
        views: tabViews,
        activeViewId: activeView?.id ?? '',
        onActiveViewChange: setActiveViewId,
        inline,
        isLoading: !listLoaded,
      }}
    >
      {listEnabled && listQuery.isError && (
        <p role="alert" data-export-database-error>
          Could not load database views.
        </p>
      )}
      {activeView ? (
        <View
          key={JSON.stringify([workspace.userId, database.id, activeView.id])}
          view={activeView}
        />
      ) : listLoaded && !(inline && syncing) ? (
        <div className="flex items-center border-b">
          <ViewTabs />
        </div>
      ) : inline ? (
        <DatabaseFrame name={database.name} />
      ) : null}
    </DatabaseViewsContext.Provider>
  );
};
