import { useEffect, useState } from 'react';

import { NumberFieldValue, type NumberFieldAttributes } from '@colanode/core';
import { RecordValueInput } from '@colanode/ui/components/records/values/record-value-input';
import { useRecord } from '@colanode/ui/contexts/record';
import { useRecordField } from '@colanode/ui/hooks/use-record-field';

interface RecordNumberValueProps {
  field: NumberFieldAttributes;
  readOnly?: boolean;
  wrap?: boolean;
}

export const RecordNumberValue = ({
  field,
  readOnly,
  wrap,
}: RecordNumberValueProps) => {
  const record = useRecord();
  const { value, setValue, clearValue } = useRecordField<NumberFieldValue>({
    field,
  });

  const [localValue, setLocalValue] = useState<string>(
    value?.value?.toString() ?? ''
  );

  useEffect(() => {
    setLocalValue(value?.value?.toString() ?? '');
  }, [value?.value]);

  const handleBlur = () => {
    if (!record.canEdit || readOnly) return;

    const trimmedValue = localValue.trim();
    if (trimmedValue === '') {
      clearValue();
      return;
    }

    const newValue = parseFloat(trimmedValue);
    if (isNaN(newValue)) {
      setLocalValue(value?.value?.toString() ?? '');
      return;
    }

    if (newValue === value?.value) {
      return;
    }

    setValue({
      type: 'number',
      value: newValue,
    });
  };

  return (
    <RecordValueInput
      value={localValue}
      readOnly={!record.canEdit || !!readOnly}
      wrap={wrap}
      onChange={setLocalValue}
      onBlur={handleBlur}
    />
  );
};
