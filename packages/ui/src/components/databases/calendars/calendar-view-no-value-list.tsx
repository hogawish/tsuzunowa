import { InView } from 'react-intersection-observer';

import { DatabaseViewFilterAttributes, FieldAttributes } from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { DatabaseRecordLink } from '@colanode/ui/components/databases/database-record-link';
import { RecordLockMark } from '@colanode/ui/components/records/record-lock-mark';
import { useViewRecordsQuery } from '@colanode/ui/hooks/use-view-records-query';

interface CalendarViewNoValueListProps {
  filters: DatabaseViewFilterAttributes[];
  field: FieldAttributes;
}

export const CalendarViewNoValueList = ({
  filters,
  field,
}: CalendarViewNoValueListProps) => {
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useViewRecordsQuery(filters);

  const records = data;

  return (
    <div className="flex flex-col gap-2 overflow-y-auto">
      {records.length === 0 && (
        <div className="text-center text-sm text-muted-foreground">
          No records with no {field.name} value
        </div>
      )}
      {records.map((record) => {
        const name = record.name ?? 'Unnamed';
        return (
          <DatabaseRecordLink
            recordId={record.id}
            full
            key={record.id}
            className="flex flex-row items-center border rounded-md p-1 gap-2 cursor-pointer hover:bg-muted"
          >
            <Avatar
              id={record.id}
              name={name}
              avatar={record.avatar}
              size="small"
            />
            <p>
              {record.locked && <RecordLockMark />}
              {name}
            </p>
          </DatabaseRecordLink>
        );
      })}
      <InView
        rootMargin="200px"
        onChange={(inView) => {
          if (inView && hasNextPage && !isFetchingNextPage) {
            fetchNextPage();
          }
        }}
      ></InView>
    </div>
  );
};
