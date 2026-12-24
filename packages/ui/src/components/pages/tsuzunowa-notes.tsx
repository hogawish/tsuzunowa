import type { NoteSummary } from '@colanode/ui/lib/transfer/messages';

const SHOWN = 100;

/** What a transfer leaves out, each with the places it concerns. */
export const TsuzunowaNotes = ({
  title,
  notes,
}: {
  title: string;
  notes: NoteSummary[];
}) => {
  if (notes.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="font-medium">{title}</p>
      <ul className="max-h-48 list-disc space-y-1 overflow-auto pl-5 text-muted-foreground">
        {notes.map((note) => (
          <li key={note.code}>
            <details>
              <summary className="cursor-pointer">
                {note.message} ({note.count.toLocaleString('en')})
              </summary>
              <ul className="pl-4">
                {note.places.slice(0, SHOWN).map((place) => (
                  <li key={place}>{place}</li>
                ))}
                {note.places.length > SHOWN && (
                  <li>and {note.places.length - SHOWN} more</li>
                )}
              </ul>
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
};
