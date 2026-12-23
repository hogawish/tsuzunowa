import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  extractNodeRole,
  type DatabaseViewFilterAttributes,
} from '@colanode/core';
import { DatabaseExportStatus } from '@colanode/ui/components/databases/database-export-status';
import {
  TIMELINE_ROW_HEIGHT,
  useTimeline,
} from '@colanode/ui/components/databases/timelines/timeline-context';
import { TimelineRow } from '@colanode/ui/components/databases/timelines/timeline-row';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';
import { useRowsPerPage } from '@colanode/ui/hooks/use-rows-per-page';

// Rows kept ready above and below the ones in sight.
const OVERSCAN = 8;

interface TimelineSectionProps {
  filters: DatabaseViewFilterAttributes[];
  /** How many rows there will be, when that is known before reading them. */
  count?: number;
  barClass?: string;
}

/**
 * One run of rows. It reads nothing until it is near the part in sight, asks
 * for the next page as the reader gets there, and draws only the rows around
 * what is in sight, so neither a long database nor many groups cost more
 * than a screenful.
 */
export const TimelineSection = ({
  filters,
  count,
  barClass,
}: TimelineSectionProps) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const { viewport } = useTimeline();
  const rowsPerPage = useRowsPerPage();
  const element = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  const [reached, setReached] = useState(false);

  // Every scroll and every change of height renders this again, which is
  // when a section can have moved.
  useLayoutEffect(() => {
    const next = element.current?.offsetTop ?? 0;
    if (next !== top) setTop(next);
    if (!reached && next < viewport.top + viewport.height * 2 + 1)
      setReached(true);
  });

  const query = useRecordsQuery(
    filters,
    view.sorts,
    undefined,
    undefined,
    undefined,
    reached
  );
  const records = query.data;

  // Nothing is measured before the first layout, or where there is none.
  const height = viewport.height || 600;
  const above = Math.floor((viewport.top - (top ?? 0)) / TIMELINE_ROW_HEIGHT);
  const first = Math.max(0, above - OVERSCAN);
  const last = above + Math.ceil(height / TIMELINE_ROW_HEIGHT) + OVERSCAN;

  const wantsMore =
    reached && last >= records.length && query.hasNextPage && query.isReady;
  useEffect(() => {
    if (wantsMore) query.fetchNextPage();
  }, [wantsMore, records.length]);

  const rows =
    reached && query.isReady
      ? records.length
      : Math.max(records.length, Math.min(count ?? 0, rowsPerPage));

  return (
    <div
      ref={element}
      className="relative"
      style={{ height: rows * TIMELINE_ROW_HEIGHT || undefined }}
    >
      <DatabaseExportStatus query={query} />
      {query.isError && (
        <p role="alert" className="sticky left-0 w-fit p-3 text-sm">
          Could not load records.
        </p>
      )}
      {reached && query.isReady && !query.isError && records.length === 0 && (
        <p className="sticky left-0 w-fit p-3 text-sm text-muted-foreground">
          No records with a date
        </p>
      )}
      {records.slice(first, Math.max(0, last)).map((record, index) => (
        <div
          key={record.id}
          className="absolute inset-x-0"
          style={{
            top: (first + index) * TIMELINE_ROW_HEIGHT,
            height: TIMELINE_ROW_HEIGHT,
          }}
        >
          <RecordProvider
            record={record}
            role={
              extractNodeRole(record, workspace.userId, workspace.groupRoles) ??
              database.role
            }
          >
            <TimelineRow barClass={barClass} />
          </RecordProvider>
        </div>
      ))}
    </div>
  );
};
