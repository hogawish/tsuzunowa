import { CircleDashed } from 'lucide-react';

import { DatabaseViewFilterAttributes, FieldAttributes } from '@colanode/core';
import { CalendarViewNoValueList } from '@colanode/ui/components/databases/calendars/calendar-view-no-value-list';
import { DatabaseExportStatus } from '@colanode/ui/components/databases/database-export-status';
import { RecordCount } from '@colanode/ui/components/databases/record-count';
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@colanode/ui/components/ui/dialog';
import {
  ScrollArea,
  ScrollViewport,
  ScrollBar,
} from '@colanode/ui/components/ui/scroll-area';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useRecordCounts } from '@colanode/ui/hooks/use-record-counts';

interface CalendarViewNoValueCountProps {
  field: FieldAttributes;
}

export const CalendarViewNoValueCount = ({
  field,
}: CalendarViewNoValueCountProps) => {
  const view = useDatabaseView();

  const filters: DatabaseViewFilterAttributes[] = [
    ...view.filters,
    {
      id: 'no_value',
      type: 'field',
      fieldId: field.id,
      operator: 'is_empty',
    },
  ];

  const noValueCountQuery = useRecordCounts(field, filters);

  const noValueCount = noValueCountQuery.data?.noValueCount ?? 0;
  if (noValueCount === 0) {
    return <DatabaseExportStatus query={noValueCountQuery} />;
  }

  return (
    <Dialog>
      <DatabaseExportStatus query={noValueCountQuery} />
      <DialogTrigger asChild>
        <div
          className="flex flex-row items-center gap-1 text-sm mr-2 hover:bg-muted hover:cursor-pointer rounded-md p-1"
          role="presentation"
        >
          <CircleDashed className="size-4" />
          <p>No {field.name}</p>
          <p>
            (<RecordCount count={noValueCount} />)
          </p>
        </div>
      </DialogTrigger>
      <DialogContent className="w-128 min-w-128 min-h-40 overflow-hidden p-4">
        <DialogHeader>
          <DialogTitle>{view.name}</DialogTitle>
          <DialogDescription>
            Record with no {field.name} value (
            <RecordCount count={noValueCount} />)
          </DialogDescription>
        </DialogHeader>
        <ScrollArea className="h-96">
          <ScrollViewport>
            <div className="max-h-none overflow-hidden pr-4">
              <CalendarViewNoValueList filters={filters} field={field} />
            </div>
          </ScrollViewport>
          <ScrollBar orientation="vertical" />
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
};
