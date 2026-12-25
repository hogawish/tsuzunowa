import { Fragment } from 'react';

import { ViewFilterButton } from '@colanode/ui/components/databases/search/view-filter-button';
import { ViewSearchBar } from '@colanode/ui/components/databases/search/view-search-bar';
import { ViewSortButton } from '@colanode/ui/components/databases/search/view-sort-button';
import { TableViewBody } from '@colanode/ui/components/databases/tables/table-view-body';
import { TableViewSettings } from '@colanode/ui/components/databases/tables/table-view-settings';
import { ViewFullscreenButton } from '@colanode/ui/components/databases/view-fullscreen-button';
import { ViewNewRecordButton } from '@colanode/ui/components/databases/view-new-record-button';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';

export const TableView = () => {
  return (
    <Fragment>
      <div className="database-table-toolbar flex flex-wrap items-center justify-between gap-x-2 border-b">
        <ViewTabs />
        <div className="invisible flex shrink-0 flex-row items-center justify-end group-hover/database:visible">
          <ViewFullscreenButton />
          <TableViewSettings />
          <ViewSortButton />
          <ViewFilterButton />
          <ViewNewRecordButton />
        </div>
      </div>
      <ViewSearchBar />
      <TableViewBody />
    </Fragment>
  );
};
