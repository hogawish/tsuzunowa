import { TextFieldAttributes, TextFieldValue } from '@colanode/core';
import { RecordValueInput } from '@colanode/ui/components/records/values/record-value-input';
import { Textarea } from '@colanode/ui/components/ui/textarea';
import { useRecord } from '@colanode/ui/contexts/record';
import { useRecordField } from '@colanode/ui/hooks/use-record-field';

interface RecordTextValueProps {
  field: TextFieldAttributes;
  readOnly?: boolean;
  multiline?: boolean;
}

export const RecordTextValue = ({
  field,
  readOnly,
  multiline,
}: RecordTextValueProps) => {
  const record = useRecord();
  const { value, setValue, clearValue } = useRecordField<TextFieldValue>({
    field,
  });

  const text = value?.value ?? '';
  const isReadOnly = !record.canEdit || !!readOnly;
  const handleChange = (newValue: string) => {
    if (newValue === '') {
      clearValue();
    } else {
      setValue({ type: 'text', value: newValue });
    }
  };

  if (!multiline)
    return (
      <RecordValueInput
        value={text}
        readOnly={isReadOnly}
        onChange={handleChange}
      />
    );

  if (isReadOnly)
    return (
      <p className="text-sm leading-6 break-words whitespace-pre-wrap">
        {text}
      </p>
    );

  return (
    // The hidden copy of the text gives the box its height, in browsers that
    // cannot size a text box by themselves too. It is also what an exported
    // page shows, since boxes to type in are left out there.
    <div className="grid grid-cols-1 text-sm leading-6">
      <p
        aria-hidden
        className="invisible col-start-1 row-start-1 min-w-0 break-words whitespace-pre-wrap"
      >
        {text}{' '}
      </p>
      <Textarea
        aria-label={field.name}
        rows={1}
        value={text}
        onChange={(event) => handleChange(event.target.value)}
        className="col-start-1 row-start-1 min-h-0 cursor-pointer resize-none overflow-hidden border-none p-0 text-sm leading-6 shadow-none focus-visible:cursor-text md:leading-6 dark:bg-transparent"
      />
    </div>
  );
};
