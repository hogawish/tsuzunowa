import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import type {
  AccountProof,
  ProviderChangeAction,
  ProviderRequirement,
  SignInProviderOverview,
  SignInProviderSettings as Settings,
} from '@colanode/core';
import { ProofForm } from '@colanode/ui/components/accounts/proof-form';
import { SignInProviderConnection } from '@colanode/ui/components/accounts/sign-in-provider-connection';
import { SignInProviderRequests } from '@colanode/ui/components/accounts/sign-in-provider-requests';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

const muted = 'text-sm text-muted-foreground';

const requirements: Record<ProviderRequirement, string> = {
  optional: 'Nobody has to use it',
  operators: 'Server operators have to use it',
  organization: 'Operators and people with your email domains have to use it',
  everyone: 'Everybody has to use it',
};

const actions: Record<ProviderChangeAction, string> = {
  connected: 'Connected',
  changed: 'Changed',
  disconnected: 'Disconnected',
  linked: 'Account connected',
  unlinked: 'Account no longer connected',
  'link-created': 'Link for an operator created on the server',
  'link-used': 'Operator signed in with a link from the server',
};

const fieldNames: Record<string, string> = {
  name: 'name',
  issuer: 'issuer',
  clientId: 'client ID',
  clientSecret: 'client secret',
  emailDomains: 'email domains',
  emailTrust: 'email addresses',
  confirmation: 'confirmation',
  twoStepMark: 'second step',
  required: 'who has to use it',
  signInAgainAfterDays: 'days until the next sign-in',
};

const count = (number: number, one: string, many: string) =>
  `${number} ${number === 1 ? one : many}`;

type Policy = Pick<Settings, 'name' | 'required' | 'signInAgainAfterDays'>;

const Consequences = ({
  accountId,
  active,
  policy,
}: {
  accountId: string;
  active: Settings;
  policy: Policy;
}) => {
  const preview = useQuery(
    {
      type: 'sign-in-provider.preview',
      accountId,
      required: policy.required,
      signInAgainAfterDays: policy.signInAgainAfterDays,
      emailDomains: active.emailDomains,
    },
    { retry: false, gcTime: 0 }
  );
  if (preview.isError)
    return <p role="alert">Could not check who this concerns.</p>;
  if (!preview.data) return <p role="status">Checking…</p>;
  const { people, notLinked, sessions, keys } = preview.data;
  if (people === 0) return <p>Everybody can still sign in as before.</p>;
  return (
    <ul className="list-disc space-y-1 pl-5">
      <li>{count(people, 'person has', 'people have')} to use it.</li>
      {notLinked > 0 && (
        <li>
          {count(notLinked, 'of them has', 'of them have')} not used it yet.
        </li>
      )}
      {sessions > 0 && (
        <li>
          {count(sessions, 'device has', 'devices have')} to sign in again.
          Edits waiting to sync stay there.
        </li>
      )}
      {keys > 0 && (
        <li>
          {count(keys, 'Agent key pauses', 'Agent keys pause')} until its owner
          has signed in with it.
        </li>
      )}
    </ul>
  );
};

const PolicyForm = ({
  accountId,
  overview,
  active,
  isPending,
  error,
  onSave,
  onCancel,
}: {
  accountId: string;
  overview: SignInProviderOverview;
  active: Settings;
  isPending: boolean;
  error: string;
  onSave: (policy: Policy, proof: AccountProof) => void;
  onCancel: () => void;
}) => {
  const [required, setRequired] = useState(active.required);
  const [asksAgain, setAsksAgain] = useState(
    active.signInAgainAfterDays !== null
  );
  const [days, setDays] = useState(String(active.signInAgainAfterDays ?? 7));
  const number = Number(days);
  const valid =
    !asksAgain || (Number.isInteger(number) && number >= 1 && number <= 3650);
  const policy: Policy = {
    name: active.name,
    required,
    signInAgainAfterDays: asksAgain ? number : null,
  };
  return (
    <div className="space-y-4 rounded-md border p-3 text-sm">
      <fieldset className="space-y-2">
        <legend className="mb-1 font-medium">Who has to use it</legend>
        {(Object.keys(requirements) as ProviderRequirement[]).map((value) => (
          <label key={value} className="flex items-center gap-2">
            <input
              type="radio"
              name="sign-in-provider-required"
              checked={required === value}
              onChange={() => setRequired(value)}
            />
            {requirements[value]}
          </label>
        ))}
      </fieldset>
      {required !== 'optional' && (
        <div className="flex flex-wrap items-center gap-2">
          <Checkbox
            id="sign-in-provider-again"
            checked={asksAgain}
            onCheckedChange={(checked) => setAsksAgain(checked === true)}
          />
          <label htmlFor="sign-in-provider-again">
            They sign in again after
          </label>
          <Input
            type="number"
            min={1}
            max={3650}
            className="w-24"
            aria-label="Days until they sign in again"
            disabled={!asksAgain}
            value={days}
            onChange={(event) => setDays(event.target.value)}
          />
          <span>days</span>
        </div>
      )}
      {valid ? (
        <>
          <Consequences accountId={accountId} active={active} policy={policy} />
          <ProofForm
            accountId={accountId}
            action="sign-in-provider"
            verification={overview.verification}
            disabled={isPending}
            label="Save"
            onProof={(proof) => onSave(policy, proof)}
          />
        </>
      ) : (
        <p role="alert">Enter a number of days between 1 and 3650.</p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button variant="outline" disabled={isPending} onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
};

const History = ({ entries }: { entries: SignInProviderOverview['history'] }) =>
  entries.length > 0 && (
    <details className="text-sm">
      <summary className="cursor-pointer">Latest changes</summary>
      <ul className="mt-2 space-y-1">
        {entries.map((entry) => (
          <li key={entry.sequence} className="text-muted-foreground">
            {new Date(entry.changedAt).toLocaleString()} ·{' '}
            {actions[entry.action]}
            {entry.fields.length > 0 &&
              ` (${entry.fields.map((field) => fieldNames[field] ?? field).join(', ')})`}
            {entry.subjectName && ` · ${entry.subjectName}`}
            {entry.actorName &&
              entry.actorName !== entry.subjectName &&
              ` · by ${entry.actorName}`}
          </li>
        ))}
      </ul>
    </details>
  );

/** One line until somebody connects a provider. */
export const SignInProviderSettings = ({
  accountId,
}: {
  accountId: string;
}) => {
  const client = useQueryClient();
  const { mutate, isPending } = useMutation();
  const [open, setOpen] = useState<'connection' | 'policy' | 'disconnect'>();
  const [error, setError] = useState('');
  const query = useQuery(
    { type: 'sign-in-provider.get', accountId },
    { retry: false }
  );
  const overview = query.data;
  const active = overview?.active;

  const show = (next?: typeof open) => {
    setOpen(next);
    setError('');
  };
  const done = () => {
    show();
    void client.invalidateQueries();
  };
  const save = (
    change:
      | ({ action: 'policy'; expectedVersion: number } & Policy & AccountProof)
      | ({ action: 'disconnect'; expectedVersion: number } & AccountProof)
  ) => {
    setError('');
    void mutate({
      input: { type: 'sign-in-provider.change', accountId, change },
      onSuccess: done,
      onError: ({ message }) => {
        setError(message);
        void query.refetch();
      },
    });
  };

  return (
    <section className="space-y-4" aria-label="Sign-in provider">
      <div>
        <h3 className="text-xl font-semibold">Sign-in provider</h3>
        <p className={muted}>
          {active
            ? `Connected to ${active.name}. ${count(overview.linkedPeople, 'person has', 'people have')} used it. ${requirements[active.required]}.`
            : 'Not connected'}
        </p>
      </div>
      {query.isError && (
        <p role="alert" className="text-sm">
          Could not load the sign-in provider.
        </p>
      )}
      {overview?.obstacle === 'not-https' && (
        <p className="text-sm">
          People have to reach this server with https before it can be
          connected.
        </p>
      )}
      {overview?.obstacle === 'no-key' && (
        <p className="text-sm">
          This server has nowhere to keep the key for the client secret. Set{' '}
          <code>account.signInProvider</code> in the server configuration.
        </p>
      )}
      {overview && !overview.obstacle && !open && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => show('connection')}>
            {active ? 'Edit connection' : 'Connect'}
          </Button>
          {active && (
            <Button variant="outline" onClick={() => show('policy')}>
              Who has to use it
            </Button>
          )}
        </div>
      )}
      {active && !open && (
        <Button variant="outline" onClick={() => show('disconnect')}>
          Disconnect
        </Button>
      )}
      {overview && open === 'connection' && (
        <SignInProviderConnection
          accountId={accountId}
          overview={overview}
          onDone={done}
          onCancel={() => show()}
        />
      )}
      {overview && active && open === 'policy' && (
        <PolicyForm
          key={overview.version}
          accountId={accountId}
          overview={overview}
          active={active}
          isPending={isPending}
          error={error}
          onCancel={() => show()}
          onSave={(policy, proof) =>
            save({
              action: 'policy',
              expectedVersion: overview.version,
              ...policy,
              ...proof,
            })
          }
        />
      )}
      {overview && active && open === 'disconnect' && (
        <div className="space-y-3 rounded-md border p-3 text-sm">
          <p className="font-medium">Disconnect {active.name}?</p>
          <p>
            Everybody signs in with a password or Google again. People who never
            set a password can set one with “Forgot password?”.
          </p>
          <ProofForm
            accountId={accountId}
            action="sign-in-provider"
            verification={overview.verification}
            disabled={isPending}
            label="Disconnect"
            onProof={(proof) =>
              save({
                action: 'disconnect',
                expectedVersion: overview.version,
                ...proof,
              })
            }
          />
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          <Button variant="outline" disabled={isPending} onClick={() => show()}>
            Cancel
          </Button>
        </div>
      )}
      {overview && overview.requests.length > 0 && !open && (
        <SignInProviderRequests accountId={accountId} overview={overview} />
      )}
      {overview && <History entries={overview.history} />}
    </section>
  );
};
