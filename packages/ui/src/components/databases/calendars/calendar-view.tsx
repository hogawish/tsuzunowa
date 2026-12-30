import { Fragment, useState } from 'react';

import { CalendarViewGrid } from '@colanode/ui/components/databases/calendars/calendar-view-grid';
import { CalendarViewNoGroup } from '@colanode/ui/components/databases/calendars/calendar-view-no-group';
import { CalendarViewNoValueCount } from '@colanode/ui/components/databases/calendars/calendar-view-no-value-count';
import { CalendarViewSettings } from '@colanode/ui/components/databases/calendars/calendar-view-settings';
import { ViewFilterButton } from '@colanode/ui/components/databases/search/view-filter-button';
import { ViewSearchBar } from '@colanode/ui/components/databases/search/view-search-bar';
import { ViewSortButton } from '@colanode/ui/components/databases/search/view-sort-button';
import { ViewFullscreenButton } from '@colanode/ui/components/databases/view-fullscreen-button';
import { ViewNewRecordButton } from '@colanode/ui/components/databases/view-new-record-button';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { getShownDateFilter } from '@colanode/ui/lib/databases';
import { toUTCDate } from '@colanode/ui/lib/utils';

export const CalendarView = () => {
  const database = useDatabase();
  const view = useDatabaseView();
  const [month, setMonth] = useState(() => new Date());

  const groupByField = database.fields.find(
    (field) => field.id === view.groupBy
  );

  const getNewRecordFilters = () => {
    // A calendar can also go by when a record was made, which nobody sets.
    if (groupByField?.type !== 'date') return [];
    const [year, index] = [month.getFullYear(), month.getMonth()];
    return [
      getShownDateFilter(
        groupByField.id,
        toUTCDate(new Date()),
        toUTCDate(new Date(year, index, 1)),
        toUTCDate(new Date(year, index + 1, 0))
      ),
    ];
  };

  return (
    <Fragment>
      <div className="flex flex-wrap items-center justify-between gap-x-2 border-b">
        <ViewTabs />
        <div className="invisible flex shrink-0 flex-row items-center justify-end group-hover/database:visible">
          {groupByField && <CalendarViewNoValueCount field={groupByField} />}
          <ViewFullscreenButton />
          <CalendarViewSettings />
          <ViewSortButton />
          <ViewFilterButton />
          <ViewNewRecordButton getFilters={getNewRecordFilters} />
        </div>
      </div>
      <ViewSearchBar />
      <div className="mt-2 w-full min-w-full max-w-full overflow-auto pr-5">
        {groupByField ? (
          <CalendarViewGrid
            field={groupByField}
            month={month}
            onMonthChange={setMonth}
          />
        ) : (
          <CalendarViewNoGroup />
        )}
      </div>
    </Fragment>
  );
};
