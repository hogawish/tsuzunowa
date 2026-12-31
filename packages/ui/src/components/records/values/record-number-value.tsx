import { NumberFieldValue, type NumberFieldAttributes } from '@colanode/core';
import { RecordValueInput } from '@colanode/ui/components/records/values/record-value-input';
import { useRecord } from '@colanode/ui/contexts/record';
import { useDraft } from '@colanode/ui/hooks/use-draft';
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

  const stored = value?.value ?? null;

  const draft = useDraft<number | null>((text, before) => {
    // Two numbers cannot both be kept. The one somebody else has put in since
    // stays, and the box shows it.
    if (!record.canEdit || readOnly || stored !== before) return;

    const trimmedValue = text.trim();
    if (trimmedValue === '') {
      clearValue();
      return;
    }

    const newValue = parseFloat(trimmedValue);
    if (isNaN(newValue) || newValue === before) return;

    setValue({ type: 'number', value: newValue });
  });

  return (
    <RecordValueInput
      value={draft.text ?? stored?.toString() ?? ''}
      readOnly={!record.canEdit || !!readOnly}
      wrap={wrap}
      onChange={(text) => draft.type(text, stored)}
      onBlur={draft.save}
    />
  );
};
