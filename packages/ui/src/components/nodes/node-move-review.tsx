import type { SpaceMoveAudience, SpaceMoveShares } from '@colanode/core';
import { useHasServer } from '@colanode/ui/contexts/server';
import {
  needsAccessReview,
  type NodeMovePreview,
} from '@colanode/ui/lib/move-node';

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

const noteShared = (people: SpaceMoveAudience['loses'] = []) =>
  people.map((person) => ({
    ...person,
    note: person.keepsShared ? 'keeps the pages shared with them' : undefined,
  }));

const Audience = ({ audience }: { audience: SpaceMoveAudience }) => (
  <div aria-live="polite" className="space-y-3">
    <People
      title="Will be able to see it"
      people={audience.gains}
      empty="Nobody new."
    />
    <People
      title="Will no longer see it"
      people={noteShared(audience.loses)}
      empty="Nobody."
    />
    <People
      title="Access will change"
      people={audience.changes.map((person) => ({
        ...person,
        note: `${person.from} → ${person.to}`,
      }))}
    />
    <People
      title="Will see more of what is inside"
      people={noteShared(audience.moreInside)}
    />
    <People
      title="Will see less of what is inside"
      people={noteShared(audience.lessInside)}
    />
  </div>
);

const count = (amount: number, one: string, many: string) =>
  amount > 0 ? [`${amount} ${amount === 1 ? one : many}`] : [];

/** What a move means, before it happens. */
export const NodeMoveReview = ({
  preview,
  shares,
  onSharesChange,
  disabled,
}: {
  preview: NodeMovePreview;
  shares: SpaceMoveShares | undefined;
  onSharesChange: (shares: SpaceMoveShares) => void;
  disabled: boolean;
}) => {
  const hasServer = useHasServer();
  const { people, groups, invitations } = preview.shares;
  const shared = [
    ...count(people, 'person', 'people'),
    ...count(groups, 'group', 'groups'),
    ...count(invitations, 'pending invitation', 'pending invitations'),
  ];
  const inside = preview.itemCount - 1;
  const summary = (
    <>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">From</dt>
        <dd className="min-w-0 break-words">{preview.from.join(' › ')}</dd>
        <dt className="text-muted-foreground">To</dt>
        <dd className="min-w-0 break-words">{preview.to.join(' › ')}</dd>
      </dl>
      <p>
        {inside === 0
          ? 'There is nothing inside it.'
          : `${inside} ${inside === 1 ? 'item' : 'items'} inside it will move with it.`}
      </p>
    </>
  );
  if (!needsAccessReview(preview))
    return (
      <div className="space-y-3 rounded border p-3 text-sm">
        {summary}
        {hasServer && (
          <p className="text-muted-foreground">
            The same people will be able to see it.
          </p>
        )}
      </div>
    );
  return (
    <div className="space-y-3 rounded border p-3 text-sm">
      {summary}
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
      {preview.invitedAbove > 0 && (
        <p>
          {preview.invitedAbove}{' '}
          {preview.invitedAbove === 1 ? 'person has' : 'people have'} been
          invited to a page above it there. They will see it as well once they
          accept.
        </p>
      )}
      {shares && preview.audience[shares].loses.length > 0 && (
        <p className="text-muted-foreground">
          For people who lose access, it is also removed from their devices the
          next time they connect.
        </p>
      )}
    </div>
  );
};
