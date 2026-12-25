import { Input } from '@colanode/ui/components/ui/input';

interface RecordValueInputProps {
  value: string;
  readOnly: boolean;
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
  onChange,
  onBlur,
}: RecordValueInputProps) => {
  if (readOnly) {
    if (value === '') return null;
    return (
      <div className="flex h-full w-full items-center text-sm">
        <span className="truncate">{value}</span>
      </div>
    );
  }

  return (
    <Input
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onBlur={onBlur}
      className="flex h-full w-full cursor-pointer flex-row items-center gap-1 border-none p-0 text-sm shadow-none dark:bg-transparent focus-visible:cursor-text"
    />
  );
};
