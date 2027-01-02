import { Plus } from 'lucide-react';
import { InView } from 'react-intersection-observer';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { extractNodeRole } from '@colanode/core';
import { DatabaseRecordLink } from '@colanode/ui/components/databases/database-record-link';
import { GalleryCover } from '@colanode/ui/components/databases/galleries/gallery-cover';
import { GallerySettings } from '@colanode/ui/components/databases/galleries/gallery-settings';
import { ViewFilterButton } from '@colanode/ui/components/databases/search/view-filter-button';
import { ViewSearchBar } from '@colanode/ui/components/databases/search/view-search-bar';
import { ViewSortButton } from '@colanode/ui/components/databases/search/view-sort-button';
import { ViewFullscreenButton } from '@colanode/ui/components/databases/view-fullscreen-button';
import { ViewNewRecordButton } from '@colanode/ui/components/databases/view-new-record-button';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { RecordCardField } from '@colanode/ui/components/records/record-card-field';
import { RecordLockMark } from '@colanode/ui/components/records/record-lock-mark';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useViewRecordsQuery } from '@colanode/ui/hooks/use-view-records-query';

export const GalleryView = ({
  viewNode,
}: {
  viewNode: LocalDatabaseViewNode;
}) => {
  const database = useDatabase();
  const view = useDatabaseView();
  const workspace = useWorkspace();
  const query = useViewRecordsQuery(view.filters);
  // Shared snapshots disclose only explicitly selected covers.
  const cover =
    database.shared &&
    (viewNode.galleryCover ?? 'first-image') === 'first-image'
      ? 'none'
      : (viewNode.galleryCover ?? 'first-image');

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-2 border-b">
        <ViewTabs />
        <div className="flex shrink-0 flex-wrap items-center justify-end">
          <ViewFullscreenButton />
          <GallerySettings view={viewNode} />
          <ViewSortButton />
          <ViewFilterButton />
          <ViewNewRecordButton />
        </div>
      </div>
      <ViewSearchBar />
      {query.isError ? (
        <p role="alert" data-export-database-error className="p-4">
          Could not load records.
        </p>
      ) : null}
      {!query.isError && !query.isReady ? (
        <p role="status" data-export-file-loading className="p-4">
          Loading records…
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-3 p-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {query.data.map((record) => {
          const role =
            extractNodeRole(record, workspace.userId, workspace.groupRoles) ??
            database.role;
          const details = (
            <div className="p-3">
              <p className="database-card-title font-medium break-words">
                {record.locked && <RecordLockMark />}
                {record.name || 'Unnamed'}
              </p>
              {view.fields.length > 0 && (
                <div
                  className={
                    viewNode.galleryCardLayout === 'compact'
                      ? 'mt-2 flex flex-wrap gap-2 text-sm empty:hidden'
                      : 'mt-2 flex flex-col gap-1 text-sm empty:hidden'
                  }
                >
                  {view.fields.map(({ field }) => (
                    <RecordCardField key={field.id} field={field} />
                  ))}
                </div>
              )}
            </div>
          );
          return (
            <InView key={record.id} rootMargin="300px">
              {({ ref, inView }) => (
                <div
                  ref={ref}
                  className="database-gallery-card min-h-36 overflow-hidden rounded-md border"
                >
                  <RecordProvider record={record} role={role}>
                    {database.shared ? (
                      <DatabaseRecordLink
                        recordId={record.id}
                        className="block w-full text-left hover:bg-accent"
                      >
                        <GalleryCover
                          record={record}
                          mode={cover}
                          size={viewNode.galleryCoverSize ?? 'medium'}
                          aspect={viewNode.galleryCoverAspect ?? 'cover'}
                          active={inView}
                        />
                        {details}
                      </DatabaseRecordLink>
                    ) : (
                      <>
                        <GalleryCover
                          record={record}
                          mode={cover}
                          size={viewNode.galleryCoverSize ?? 'medium'}
                          aspect={viewNode.galleryCoverAspect ?? 'cover'}
                          active={inView}
                        />
                        <DatabaseRecordLink
                          recordId={record.id}
                          className="block h-full hover:bg-accent"
                        >
                          {details}
                        </DatabaseRecordLink>
                      </>
                    )}
                  </RecordProvider>
                </div>
              )}
            </InView>
          );
        })}
        {database.canCreateRecord && !database.shared && (
          <button
            type="button"
            className="flex min-h-36 items-center justify-center gap-1 rounded-md border text-muted-foreground hover:bg-accent"
            onClick={() => view.createRecord()}
          >
            <Plus className="size-4" />
            Add record
          </button>
        )}
      </div>
      <InView
        rootMargin="300px"
        onChange={(visible) => {
          if (visible && query.hasNextPage && !query.isFetchingNextPage)
            query.fetchNextPage();
        }}
      >
        <div className="h-4" />
      </InView>
      {query.isFetchingNextPage && (
        <p role="status" className="p-3 text-sm">
          Loading more records…
        </p>
      )}
    </>
  );
};
