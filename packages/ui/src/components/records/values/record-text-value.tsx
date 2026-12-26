import { TextFieldAttributes, TextFieldValue } from '@colanode/core';
import { RecordGrowingText } from '@colanode/ui/components/records/values/record-growing-text';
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

  if (!multiline && isReadOnly)
    return <RecordValueInput value={text} readOnly onChange={handleChange} />;

  if (!multiline)
    return (
      // A box for one line would drop the line breaks at the first change. This
      // one shows the first line, and opens over the rows below to be typed in.
      <div className="relative h-full w-full text-sm leading-6">
        <p
          aria-hidden
          className="invisible absolute inset-0 overflow-hidden whitespace-pre-wrap"
        >
          {text}
        </p>
        <Textarea
          rows={Math.min(text.split('\n').length, 8)}
          // The table makes room below its last row for a box that opens.
          data-opens={text.includes('\n') || text.length > 15 || undefined}
          value={text}
          onChange={(event) => handleChange(event.target.value)}
          onBlur={({ currentTarget: box }) => {
            box.scrollTop = 0;
            box.scrollLeft = 0;
          }}
          className="absolute inset-x-0 top-0 h-6 min-h-6 cursor-pointer resize-none overflow-hidden rounded-none border-none p-0 text-sm leading-6 whitespace-pre shadow-none transition-none focus:h-auto focus:max-h-48 focus:cursor-text focus:overflow-y-auto focus:bg-background focus:whitespace-pre-wrap md:leading-6 dark:bg-transparent dark:focus:bg-background"
        />
      </div>
    );

  if (isReadOnly)
    return (
      <p className="text-sm leading-6 break-words whitespace-pre-wrap">
        {text}
      </p>
    );

  return (
    <RecordGrowingText
      aria-label={field.name}
      value={text}
      onChange={(event) => handleChange(event.target.value)}
    />
  );
};
