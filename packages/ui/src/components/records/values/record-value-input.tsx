import { RecordGrowingText } from '@colanode/ui/components/records/values/record-growing-text';
import { Input } from '@colanode/ui/components/ui/input';
import { isOwnInput } from '@colanode/ui/lib/own-input';

interface RecordValueInputProps {
  value: string;
  readOnly: boolean;
  /** Go on in further lines when the value does not fit in one. */
  wrap?: boolean;
  onChange: (value: string) => void;
  onBlur?: () => void;
}

/**
 * The one-line box of a text, number, URL, email or phone field. Someone who
 * cannot type in it sees the text alone.
 */
export const RecordValueInput = ({
  value,
  readOnly,
  wrap,
  onChange,
  onBlur,
}: RecordValueInputProps) => {
  if (readOnly) {
    if (value === '') return null;
    if (wrap) return <p className="text-sm leading-6 break-words">{value}</p>;
    return (
      <div className="flex h-full w-full items-center text-sm">
        <span className="truncate">{value}</span>
      </div>
    );
  }

  if (wrap)
    return (
      <RecordGrowingText
        value={value}
        // The value itself stays one line, as in the box below.
        onChange={(event) => {
          if (isOwnInput(event))
            onChange(event.target.value.replace(/[\r\n]+/g, ''));
        }}
        onBlur={onBlur}
      />
    );

  return (
    <Input
      value={value}
      onChange={(event) => {
        if (isOwnInput(event)) onChange(event.target.value);
      }}
      onBlur={onBlur}
      className="flex h-full w-full cursor-pointer flex-row items-center gap-1 border-none p-0 text-sm shadow-none dark:bg-transparent focus-visible:cursor-text"
    />
  );
};
