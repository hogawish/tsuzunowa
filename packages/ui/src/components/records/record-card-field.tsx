import type { FieldAttributes } from '@colanode/core';
import { RecordFieldValue } from '@colanode/ui/components/records/record-field-value';
import { useRecord } from '@colanode/ui/contexts/record';
import { isRecordFieldEmpty } from '@colanode/ui/lib/records';
import { cn } from '@colanode/ui/lib/utils';

/**
 * A field on a card or a list row, which is there to be read. A field with no
 * value takes no space.
 */
export const RecordCardField = ({
  field,
  className,
}: {
  field: FieldAttributes;
  className?: string;
}) => {
  const record = useRecord();
  if (isRecordFieldEmpty(record, field)) return null;

  return (
    <div className={cn('min-w-0 max-w-full', className)} title={field.name}>
      <RecordFieldValue field={field} readOnly />
    </div>
  );
};
