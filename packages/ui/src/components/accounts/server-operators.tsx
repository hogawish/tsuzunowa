import { useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useState } from 'react';

import { AccountStatus, type ServerOperator } from '@colanode/core';
import {
  type Proof,
  ProofForm,
} from '@colanode/ui/components/accounts/proof-form';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

type Person = Pick<ServerOperator, 'id' | 'name' | 'email' | 'avatar'>;
type Change =
  | { action: 'add'; person: Person }
  | { action: 'remove'; person: ServerOperator };

const muted = 'text-sm text-muted-foreground';

const at = (time: string) => new Date(time).toLocaleString();

const describeOrigin = (operator: ServerOperator) => {
  if (operator.fromConfiguration)
    return 'Named in the server configuration. Remove them there.';
  const how = operator.addedBy ? `by ${operator.addedBy}` : 'on the server';
  return `Added ${how}${operator.addedAt ? ` on ${at(operator.addedAt)}` : ''}`;
};

const PersonLines = ({
  person,
  children,
}: {
  person: Person;
  children?: React.ReactNode;
}) => (
  <>
    <Avatar id={person.id} name={person.name} avatar={person.avatar} />
    <div className="min-w-0 grow break-words">
      <p className="text-sm font-medium leading-none">{person.name}</p>
      <p className={muted}>{person.email}</p>
      {children}
    </div>
  </>
);

const FindPerson = ({
  accountId,
  onChoose,
}: {
  accountId: string;
  onChoose: (person: Person) => void;
}) => {
  const [search, setSearch] = useState('');
  const text = useDeferredValue(search.trim());
  const accounts = useQuery(
    { type: 'account.suspensions', accountId, search: text, suspended: false },
    { retry: false, gcTime: 0, enabled: text !== '' }
  );
  const page = text === '' ? undefined : accounts.data;
  const people = page?.items.filter(
    ({ status, isOperator }) => status === AccountStatus.Active && !isOperator
  );
  return (
    <div className="space-y-3">
      <Input
        type="search"
        autoFocus
        aria-label="Find the new operator"
        placeholder="Search by name or email"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      {text !== '' && accounts.isError && (
        <p role="alert" className="text-sm">
          Could not load accounts.
        </p>
      )}
      {people?.length === 0 && !page?.nextCursor && (
        <p className={muted}>
          Nobody matches who can sign in and is not an operator yet.
        </p>
      )}
      <ul className="space-y-3">
        {people?.map((person) => (
          <li key={person.id} className="flex items-center gap-3">
            <PersonLines person={person} />
            <Button
              variant="outline"
              size="sm"
              aria-label={`Choose ${person.name}, ${person.email}`}
              onClick={() => onChoose(person)}
            >
              Choose
            </Button>
          </li>
        ))}
      </ul>
      {page?.nextCursor && (
        <p className={muted}>
          More accounts match. Type more of the name or email address.
        </p>
      )}
    </div>
  );
};

const Consequences = ({ change }: { change: Change }) => {
  if (change.action === 'add')
    return (
      <p>
        They can manage the whole server: accounts, security, keys and storage.
        They can also add and remove operators.
      </p>
    );
  const { isSelf, managementKeys } = change.person;
  return (
    <>
      <p>
        {isSelf
          ? 'You lose Server administration right away.'
          : 'They lose Server administration right away.'}{' '}
        The account stays.
      </p>
      {managementKeys > 0 && (
        <p>
          {managementKeys === 1
            ? '1 management key for the whole server stops working for good. If it is still in use, replace it first.'
            : `${managementKeys} management keys for the whole server stop working for good. If they are still in use, replace them first.`}
        </p>
      )}
    </>
  );
};

export const ServerOperators = ({ accountId }: { accountId: string }) => {
  const [isAdding, setIsAdding] = useState(false);
  const [change, setChange] = useState<Change>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const client = useQueryClient();
  const { mutate, isPending } = useMutation();
  const query = useQuery(
    { type: 'server-operators.get', accountId },
    // Whoever hands over waits here until the next operator got in.
    { retry: false, refetchInterval: 30_000 }
  );
  const operators = query.data?.operators;
  const active = operators?.filter(
    ({ status }) => status === AccountStatus.Active
  );
  const isLast = ({ id }: ServerOperator) =>
    active?.length === 1 && active[0]!.id === id;

  const start = (next?: Change) => {
    setChange(next);
    setIsAdding(false);
    setNotice(undefined);
    setError(undefined);
  };
  const save = ({ action, person }: Change, proof: Proof) => {
    setError(undefined);
    void mutate({
      input: {
        type: 'server-operator.change',
        accountId,
        action,
        targetAccountId: person.id,
        ...proof,
      },
      onSuccess: () => {
        start();
        setNotice(
          action === 'add'
            ? `${person.name} is a server operator now.`
            : `${person.name} is no longer a server operator.`
        );
        // Also the menus, and what the other lists say about this person.
        void client.invalidateQueries();
      },
      onError: ({ message }) => {
        setError(message);
        void query.refetch();
      },
    });
  };

  const confirmation = change && query.data && (
    <div className="space-y-3 rounded-md border p-3 text-sm">
      <p className="font-medium">
        {change.action === 'add'
          ? `Make ${change.person.name} (${change.person.email}) a server operator?`
          : `Remove ${change.person.name} (${change.person.email}) as a server operator?`}
      </p>
      <Consequences change={change} />
      <ProofForm
        accountId={accountId}
        action="server-operators"
        verification={query.data.verification}
        disabled={isPending}
        label={change.action === 'add' ? 'Add' : 'Remove'}
        onProof={(proof) => save(change, proof)}
      />
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button variant="outline" disabled={isPending} onClick={() => start()}>
        Cancel
      </Button>
    </div>
  );

  return (
    <section className="space-y-4 border-b pb-6" aria-label="Server operators">
      <div>
        <h3 className="text-xl font-semibold">Server operators</h3>
        <p className={muted}>
          They manage the whole server. To hand over, add the next operator, see
          that they got in, then remove the one who leaves.
        </p>
      </div>
      {query.isError && <p role="alert">Could not load the operators.</p>}
      {active?.length === 1 && (
        <p className="text-sm">
          Only {active[0]!.isSelf ? 'you' : active[0]!.name} can manage this
          server now.
        </p>
      )}
      <ul className="space-y-3">
        {operators?.map((operator) => (
          <li key={operator.id} className="space-y-3">
            <div className="flex items-center gap-3">
              <PersonLines person={operator}>
                <p className="text-xs text-muted-foreground">
                  {describeOrigin(operator)}
                </p>
                {!operator.isSelf && (
                  <p className="text-xs text-muted-foreground">
                    {operator.status !== AccountStatus.Active
                      ? 'Cannot sign in now'
                      : operator.openedAt
                        ? `Last opened Server administration on ${at(operator.openedAt)}`
                        : 'Has not opened Server administration yet'}
                  </p>
                )}
              </PersonLines>
              {operator.isSelf && <span className={muted}>You</span>}
              {!operator.fromConfiguration && !isLast(operator) && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isPending}
                  aria-label={`Remove ${operator.name}, ${operator.email}`}
                  onClick={() => start({ action: 'remove', person: operator })}
                >
                  Remove
                </Button>
              )}
            </div>
            {change?.action === 'remove' &&
              change.person.id === operator.id &&
              confirmation}
          </li>
        ))}
      </ul>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {change?.action === 'add' && confirmation}
      {isAdding && (
        <div className="space-y-3 rounded-md border p-3">
          <FindPerson
            accountId={accountId}
            onChoose={(person) => start({ action: 'add', person })}
          />
          <Button variant="outline" onClick={() => start()}>
            Cancel
          </Button>
        </div>
      )}
      {operators && !isAdding && change?.action !== 'add' && (
        <Button
          variant="outline"
          disabled={isPending}
          onClick={() => {
            start();
            setIsAdding(true);
          }}
        >
          Add operator
        </Button>
      )}
    </section>
  );
};
