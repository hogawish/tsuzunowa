import type {
  SpaceMoveAudience,
  SpaceMovePreview,
  SpaceMoveShares,
} from '@colanode/core';

const SHOWN = 8;

const People = ({
  title,
  people,
  empty,
}: {
  title: string;
  people: { id: string; name: string; note?: string }[];
  empty?: string;
}) => {
  if (people.length === 0 && !empty) return null;
  const line = (person: (typeof people)[number]) => (
    <li key={person.id}>
      {person.name}
      {person.note && (
        <span className="text-muted-foreground"> — {person.note}</span>
      )}
    </li>
  );
  return (
    <section>
      <h3 className="font-medium">
        {title} ({people.length})
      </h3>
      {people.length === 0 ? (
        <p className="text-muted-foreground">{empty}</p>
      ) : (
        <ul className="list-disc pl-5">{people.slice(0, SHOWN).map(line)}</ul>
      )}
      {people.length > SHOWN && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            Show {people.length - SHOWN} more
          </summary>
          <ul className="list-disc pl-5">{people.slice(SHOWN).map(line)}</ul>
        </details>
      )}
    </section>
  );
};

const Audience = ({ audience }: { audience: SpaceMoveAudience }) => (
  <div aria-live="polite" className="space-y-3">
    <People
      title="Will be able to see it"
      people={audience.gains}
      empty="Nobody new."
    />
    <People
      title="Will no longer see it"
      people={audience.loses.map((person) => ({
        ...person,
        note: person.keepsShared
          ? 'keeps the pages shared with them'
          : undefined,
      }))}
      empty="Nobody."
    />
    <People
      title="Access will change"
      people={audience.changes.map((person) => ({
        ...person,
        note: `${person.from} → ${person.to}`,
      }))}
    />
  </div>
);

const count = (amount: number, one: string, many: string) =>
  amount > 0 ? [`${amount} ${amount === 1 ? one : many}`] : [];

/** What a move to another Space means, before it happens. */
export const SpaceMoveReview = ({
  preview,
  shares,
  onSharesChange,
  disabled,
}: {
  preview: Extract<SpaceMovePreview, { status: 'ready' }>;
  shares: SpaceMoveShares | undefined;
  onSharesChange: (shares: SpaceMoveShares) => void;
  disabled: boolean;
}) => {
  const { people, groups, invitations } = preview.shares;
  const shared = [
    ...count(people, 'person', 'people'),
    ...count(groups, 'group', 'groups'),
    ...count(invitations, 'pending invitation', 'pending invitations'),
  ];
  return (
    <div className="space-y-3 rounded border p-3 text-sm">
      <p>
        {preview.itemCount} {preview.itemCount === 1 ? 'item' : 'items'} will
        move from {preview.fromSpace} to {preview.toSpace}.
      </p>
      {shared.length > 0 && (
        <fieldset className="space-y-1" disabled={disabled}>
          <legend className="font-medium">
            Some of these pages are shared on their own ({shared.join(', ')})
          </legend>
          {(
            [
              ['keep', 'Keep sharing them'],
              ['remove', 'Stop sharing them'],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className="flex items-center gap-2">
              <input
                type="radio"
                name="space-move-shares"
                value={value}
                checked={shares === value}
                onChange={() => onSharesChange(value)}
              />
              {label}
            </label>
          ))}
        </fieldset>
      )}
      {shares ? (
        <Audience audience={preview.audience[shares]} />
      ) : (
        <p className="text-muted-foreground">
          Choose one to see who will have access.
        </p>
      )}
      <p className="text-muted-foreground">
        For people who lose access, it is also removed from their devices the
        next time they connect.
      </p>
    </div>
  );
};
