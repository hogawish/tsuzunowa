import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { CanvasSurface } from '@colanode/ui/components/databases/canvas/canvas-surface';
import { DatabaseRecordLink } from '@colanode/ui/components/databases/database-record-link';
import { ViewFilterButton } from '@colanode/ui/components/databases/search/view-filter-button';
import { ViewSearchBar } from '@colanode/ui/components/databases/search/view-search-bar';
import { ViewSettings } from '@colanode/ui/components/databases/view-settings';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useViewRecordsQuery } from '@colanode/ui/hooks/use-view-records-query';

export const CanvasView = ({
  viewNode,
}: {
  viewNode: LocalDatabaseViewNode;
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const result = useViewRecordsQuery(view.filters);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-2 border-b">
        <ViewTabs />
        <div className="flex shrink-0 items-center justify-end">
          <ViewSettings />
          <ViewFilterButton />
        </div>
      </div>
      <ViewSearchBar />
      {result.isError ? (
        <p role="alert" data-export-database-error>
          Could not load records.
        </p>
      ) : !result.isReady ? (
        <p role="status" data-export-file-loading>
          Loading records…
        </p>
      ) : (
        <CanvasSurface
          key={viewNode.id}
          records={result.data.map((record) => ({
            id: record.id,
            name: record.name,
            details: database.fields
              .slice(0, 2)
              .map((field) => {
                const value = record.fields[field.id]?.value;
                return `${field.name}: ${Array.isArray(value) ? value.join(', ') : (value ?? '—')}`;
              })
              .join(' · '),
          }))}
          canvas={viewNode.canvas}
          canEdit={database.canEdit && !database.isLocked && !database.shared}
          onChange={async (operation) => {
            const response = await window.colanode.executeMutation({
              type: 'canvas.update',
              userId: workspace.userId,
              databaseId: database.id,
              viewId: view.id,
              operation,
            });
            if (!response.success) throw new Error(response.error.message);
          }}
          renderLink={(record) => (
            <DatabaseRecordLink
              recordId={record.id}
              className="underline-offset-4 hover:underline"
            >
              {record.name || 'Unnamed'}
            </DatabaseRecordLink>
          )}
        />
      )}
      {result.hasNextPage && (
        <Button
          variant="outline"
          onClick={() => void result.fetchNextPage()}
          disabled={result.isFetchingNextPage}
        >
          Load more records
        </Button>
      )}
    </>
  );
};
