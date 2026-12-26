import { Plus } from 'lucide-react';
import { useMemo, useRef } from 'react';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import type { DateFieldAttributes } from '@colanode/core';
import { CalendarViewNoValueCount } from '@colanode/ui/components/databases/calendars/calendar-view-no-value-count';
import { ViewFilterButton } from '@colanode/ui/components/databases/search/view-filter-button';
import { ViewSearchBar } from '@colanode/ui/components/databases/search/view-search-bar';
import { ViewSortButton } from '@colanode/ui/components/databases/search/view-sort-button';
import { TimelineGrid } from '@colanode/ui/components/databases/timelines/timeline-grid';
import { TimelineViewNoDate } from '@colanode/ui/components/databases/timelines/timeline-view-no-date';
import { TimelineViewSettings } from '@colanode/ui/components/databases/timelines/timeline-view-settings';
import { ViewFullscreenButton } from '@colanode/ui/components/databases/view-fullscreen-button';
import { ViewNewRecordButton } from '@colanode/ui/components/databases/view-new-record-button';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { getShownDateFilter } from '@colanode/ui/lib/databases';
import { getToday, toDate, type TimelineDay } from '@colanode/ui/lib/timeline';

export const TimelineView = ({
  viewNode,
}: {
  viewNode: LocalDatabaseViewNode;
}) => {
  const database = useDatabase();
  const view = useDatabaseView();
  const timeline = viewNode.timeline ?? {};

  const dateFields = useMemo(
    () =>
      database.fields.filter(
        (field): field is DateFieldAttributes => field.type === 'date'
      ),
    [database.fields]
  );
  const startField = dateFields.find(({ id }) => id === timeline.startFieldId);
  const endField = dateFields.find(
    ({ id }) => id === timeline.endFieldId && id !== startField?.id
  );

  const shownDays = useRef<{ first: TimelineDay; last: TimelineDay }>(null);
  const getNewRecordFilters = () => {
    if (!startField) return [];
    const today = getToday();
    const { first, last } = shownDays.current ?? { first: today, last: today };
    return [
      getShownDateFilter(
        startField.id,
        toDate(today),
        toDate(first),
        toDate(last)
      ),
    ];
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-2 border-b">
        <ViewTabs />
        <div className="invisible flex shrink-0 flex-row items-center justify-end group-hover/database:visible">
          <ViewFullscreenButton />
          <TimelineViewSettings timeline={timeline} dateFields={dateFields} />
          <ViewSortButton />
          <ViewFilterButton />
          <ViewNewRecordButton getFilters={getNewRecordFilters} />
        </div>
      </div>
      <ViewSearchBar />
      {startField ? (
        <TimelineGrid
          startField={startField}
          endField={endField}
          initialScale={timeline.scale ?? 'week'}
          shownDays={shownDays}
          actions={
            <>
              {/* Always in sight: these records are in the view and have no
                  bar, and nothing else here would say so. */}
              <CalendarViewNoValueCount field={startField} />
              {database.canCreateRecord && !database.shared && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => view.createRecord(getNewRecordFilters())}
                >
                  <Plus className="size-4" /> Add record
                </Button>
              )}
            </>
          }
        />
      ) : (
        <TimelineViewNoDate dateFields={dateFields} />
      )}
    </>
  );
};
