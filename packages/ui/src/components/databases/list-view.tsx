import { Plus } from 'lucide-react';

import { extractNodeRole } from '@colanode/core';
import { DatabaseRecordLink } from '@colanode/ui/components/databases/database-record-link';
import { ViewFilterButton } from '@colanode/ui/components/databases/search/view-filter-button';
import { ViewSearchBar } from '@colanode/ui/components/databases/search/view-search-bar';
import { ViewSortButton } from '@colanode/ui/components/databases/search/view-sort-button';
import { ViewFieldSettings } from '@colanode/ui/components/databases/view-field-settings';
import { ViewFullscreenButton } from '@colanode/ui/components/databases/view-fullscreen-button';
import { ViewSettings } from '@colanode/ui/components/databases/view-settings';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { RecordFieldValue } from '@colanode/ui/components/records/record-field-value';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';

export const ListView = () => {
  const database = useDatabase();
  const view = useDatabaseView();
  const workspace = useWorkspace();
  const query = useRecordsQuery(view.filters, view.sorts);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-2 border-b">
        <ViewTabs />
        <div className="flex shrink-0 flex-wrap items-center justify-end">
          <ViewFullscreenButton />
          <ViewSettings>
            <ViewFieldSettings />
          </ViewSettings>
          <ViewSortButton />
          <ViewFilterButton />
        </div>
      </div>
      <ViewSearchBar />
      {query.isError && (
        <p role="alert" data-export-database-error className="p-3">
          Could not load records.
        </p>
      )}
      {!query.isError && (!query.isReady || query.isAwaitingRows) && (
        <p role="status" data-export-file-loading className="p-3">
          Loading records…
        </p>
      )}
      <ul className="divide-y px-2">
        {query.data.map((record) => {
          const role =
            extractNodeRole(record, workspace.userId, workspace.groupRoles) ??
            database.role;
          return (
            <li
              key={record.id}
              className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-2 py-2"
            >
              <RecordProvider record={record} role={role}>
                <DatabaseRecordLink
                  recordId={record.id}
                  className="min-w-0 rounded px-1 py-1 text-left hover:bg-accent"
                >
                  <span className="min-w-0 break-words font-medium">
                    {record.name || 'Unnamed'}
                  </span>
                </DatabaseRecordLink>
                {view.fields.length > 0 && (
                  <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
                    {view.fields.map(({ field }) => (
                      <div
                        key={field.id}
                        className="min-w-0"
                        title={field.name}
                      >
                        <RecordFieldValue field={field} readOnly />
                      </div>
                    ))}
                  </div>
                )}
              </RecordProvider>
            </li>
          );
        })}
      </ul>
      {query.isReady &&
        !query.isError &&
        !query.isAwaitingRows &&
        !query.data.length && (
          <p className="p-3 text-sm text-muted-foreground">No records</p>
        )}
      <div className="flex flex-wrap items-center gap-2 p-2">
        {query.hasNextPage && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={query.isFetchingNextPage}
            onClick={() => query.fetchNextPage()}
          >
            {query.isFetchingNextPage ? 'Loading…' : 'Load more records'}
          </Button>
        )}
        {database.canCreateRecord && !database.shared && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => view.createRecord()}
          >
            <Plus className="size-4" /> Add record
          </Button>
        )}
      </div>
    </>
  );
};
