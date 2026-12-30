import { EmailFieldAttributes, StringFieldValue } from '@colanode/core';
import { RecordValueInput } from '@colanode/ui/components/records/values/record-value-input';
import { useRecord } from '@colanode/ui/contexts/record';
import { useRecordField } from '@colanode/ui/hooks/use-record-field';

interface RecordEmailValueProps {
  field: EmailFieldAttributes;
  readOnly?: boolean;
  wrap?: boolean;
}

export const RecordEmailValue = ({
  field,
  readOnly,
  wrap,
}: RecordEmailValueProps) => {
  const record = useRecord();
  const { value, setValue, clearValue } = useRecordField<StringFieldValue>({
    field,
  });

  return (
    <RecordValueInput
      value={value?.value ?? ''}
      readOnly={!record.canEdit || !!readOnly}
      wrap={wrap}
      onChange={(newValue) => {
        if (newValue === '') {
          clearValue();
        } else {
          setValue({ type: 'string', value: newValue });
        }
      }}
    />
  );
};
