import { copyText } from '@colanode/ui/lib/refused-changes';
import type { RowFailure } from '@colanode/ui/lib/row-work';

const NAMES_SHOWN = 20;

/** Which rows were left as they are, and why. */
export const RowFailures = ({
  failures,
  notes,
}: {
  failures: RowFailure[];
  notes: string[];
}) => {
  const byReason = new Map<string, string[]>();
  for (const { name, reason } of failures) {
    const names = byReason.get(reason) ?? [];
    names.push(name.trim() || 'Untitled');
    byReason.set(reason, names);
  }

  return (
    <div className="flex flex-col gap-2">
      {notes.length > 0 && <p>{notes.join(' ')}</p>}
      <ul
        aria-label="Rows that were left as they are"
        className="flex max-h-40 flex-col gap-1.5 overflow-auto"
      >
        {[...byReason].map(([reason, names]) => (
          <li key={reason}>
            <p>{`${reason} (${names.length.toLocaleString('en')})`}</p>
            <p className="text-muted-foreground">
              {names.slice(0, NAMES_SHOWN).join(', ')}
              {names.length > NAMES_SHOWN &&
                ` and ${(names.length - NAMES_SHOWN).toLocaleString('en')} more`}
            </p>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="w-fit underline"
        onClick={() =>
          copyText(
            [...byReason]
              .map(([reason, names]) => [reason, ...names].join('\n'))
              .join('\n\n')
          )
        }
      >
        Copy the list
      </button>
    </div>
  );
};
