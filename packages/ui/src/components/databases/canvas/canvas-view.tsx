import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { extractNodeRole } from '@colanode/core';
import { CanvasSurface } from '@colanode/ui/components/databases/canvas/canvas-surface';
import { DatabaseRecordLink } from '@colanode/ui/components/databases/database-record-link';
import { ViewFilterButton } from '@colanode/ui/components/databases/search/view-filter-button';
import { ViewSearchBar } from '@colanode/ui/components/databases/search/view-search-bar';
import { ViewNewRecordButton } from '@colanode/ui/components/databases/view-new-record-button';
import { ViewSettings } from '@colanode/ui/components/databases/view-settings';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { RecordFieldValue } from '@colanode/ui/components/records/record-field-value';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useViewRecordsQuery } from '@colanode/ui/hooks/use-view-records-query';
import { isRecordFieldEmpty } from '@colanode/ui/lib/records';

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
          <ViewNewRecordButton />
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
            details: (
              <RecordProvider
                record={record}
                role={
                  extractNodeRole(
                    record,
                    workspace.userId,
                    workspace.groupRoles
                  ) ?? database.role
                }
              >
                {database.fields
                  .slice(0, 2)
                  .filter((field) => !isRecordFieldEmpty(record, field))
                  .map((field) => (
                    // Two of these fill what a card has under its name.
                    <div
                      key={field.id}
                      className="flex h-[22px] items-center gap-1"
                    >
                      <span
                        className="max-w-20 shrink-0 truncate"
                        title={field.name}
                      >
                        {field.name}
                      </span>
                      <div className="h-full min-w-0 flex-1 overflow-hidden">
                        <RecordFieldValue field={field} readOnly />
                      </div>
                    </div>
                  ))}
              </RecordProvider>
            ),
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
