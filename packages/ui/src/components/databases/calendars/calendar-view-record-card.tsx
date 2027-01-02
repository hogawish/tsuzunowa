import { Lock } from 'lucide-react';

import { DatabaseRecordLink } from '@colanode/ui/components/databases/database-record-link';
import { RecordCardField } from '@colanode/ui/components/records/record-card-field';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useRecord } from '@colanode/ui/contexts/record';

export const CalendarViewRecordCard = () => {
  const view = useDatabaseView();
  const record = useRecord();

  const name = record.name;
  const hasName = name !== null && name !== '';

  return (
    <DatabaseRecordLink
      recordId={record.id}
      key={record.id}
      className="animate-fade-in flex justify-start items-start cursor-pointer flex-col gap-1 rounded-md border p-1 pl-2 hover:bg-accent"
    >
      <p className={hasName ? '' : 'text-muted-foreground'}>
        {record.locked && (
          <span title="Locked" className="mr-1 inline-block align-middle">
            <Lock
              aria-label="Locked"
              className="size-3.5 text-muted-foreground"
            />
          </span>
        )}
        {hasName ? name : 'Unnamed'}
      </p>
      {view.fields.length > 0 && (
        <div className="mt-2 flex flex-col gap-1 empty:hidden">
          {view.fields.map((viewField) => {
            if (!viewField.display) {
              return null;
            }

            return (
              <RecordCardField
                key={viewField.field.id}
                field={viewField.field}
              />
            );
          })}
        </div>
      )}
    </DatabaseRecordLink>
  );
};
