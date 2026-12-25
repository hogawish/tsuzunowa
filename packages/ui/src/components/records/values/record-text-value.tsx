import { TextFieldAttributes, TextFieldValue } from '@colanode/core';
import { RecordValueInput } from '@colanode/ui/components/records/values/record-value-input';
import { useRecord } from '@colanode/ui/contexts/record';
import { useRecordField } from '@colanode/ui/hooks/use-record-field';

interface RecordTextValueProps {
  field: TextFieldAttributes;
  readOnly?: boolean;
}

export const RecordTextValue = ({ field, readOnly }: RecordTextValueProps) => {
  const record = useRecord();
  const { value, setValue, clearValue } = useRecordField<TextFieldValue>({
    field,
  });

  return (
    <RecordValueInput
      value={value?.value ?? ''}
      readOnly={!record.canEdit || !!readOnly}
      onChange={(newValue) => {
        if (newValue === '') {
          clearValue();
        } else {
          setValue({ type: 'text', value: newValue });
        }
      }}
    />
  );
};
