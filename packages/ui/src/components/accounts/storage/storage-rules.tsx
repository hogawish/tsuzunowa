import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  formatBytes,
  serverStorageId,
  type ServerStorageOverview,
  type StorageAmount,
  type StorageFileKind,
  storageFileKinds,
  type StorageRule,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

export const amountText = ({ files, bytes }: StorageAmount) =>
  `${files.toLocaleString()} ${files === 1 ? 'file' : 'files'}, ${formatBytes(bytes, 1)}`;

const mb = 1024 ** 2;
// Tells the rules apart on the screen while they are moved around.
let lastKey = 0;
const nextKey = () => String(++lastKey);
const kindLabels: Record<StorageFileKind, string> = {
  image: 'Images',
  video: 'Videos',
  audio: 'Audio',
  pdf: 'PDF',
  other: 'Other files',
};
const select = 'block w-full rounded-md border bg-background p-2 text-sm';

const newRule = (storageId: string): StorageRule => ({
  workspaces: 'all',
  kinds: null,
  minBytes: 100 * mb,
  storageId,
});

/** What keeps a rule from being saved, in words for the person who edits it. */
const findProblem = ({ workspaces, kinds, minBytes }: StorageRule) =>
  typeof workspaces === 'object' &&
  'only' in workspaces &&
  !workspaces.only.length
    ? 'Choose at least one workspace.'
    : kinds && !kinds.length
      ? 'Choose at least one kind of file.'
      : !Number.isSafeInteger(minBytes) || minBytes < 0
        ? 'Enter a size of 0 or more.'
        : undefined;

const toggle = <T,>(list: T[], value: T, on: boolean) =>
  on ? [...list, value] : list.filter((item) => item !== value);

const RuleEditor = ({
  rule,
  number,
  overview,
  fits,
  onChange,
}: {
  rule: StorageRule;
  number: number;
  overview: ServerStorageOverview;
  fits?: StorageAmount;
  onChange: (rule: StorageRule) => void;
}) => {
  const [minText, setMinText] = useState(String(rule.minBytes / mb));
  const { workspaces, kinds } = rule;
  const mode =
    workspaces === 'all' ? 'all' : 'only' in workspaces ? 'only' : 'except';
  const chosen =
    workspaces === 'all'
      ? []
      : 'only' in workspaces
        ? workspaces.only
        : workspaces.except;
  const choose = (mode: 'only' | 'except', ids: string[]): StorageRule => ({
    ...rule,
    workspaces: mode === 'only' ? { only: ids } : { except: ids },
  });
  const problem = findProblem(rule);
  // Those that have been deleted since can still be taken out of the rule.
  const listed = [
    ...overview.workspaces.filter(
      ({ personal }) => mode === 'only' || !personal
    ),
    ...chosen
      .filter((id) => !overview.workspaces.some((known) => known.id === id))
      .map((id) => ({ id, name: `Deleted workspace ${id}`, personal: false })),
  ];
  const storages = overview.storages.filter(
    ({ id, movable, registered }) =>
      (movable && registered) || id === rule.storageId
  );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-2 text-sm">
        <label className="block space-y-1">
          Workspaces
          <select
            className={select}
            value={mode}
            onChange={({ target }) =>
              onChange(
                target.value === 'all'
                  ? { ...rule, workspaces: 'all' }
                  : choose(target.value as 'only' | 'except', [])
              )
            }
          >
            <option value="all">All, except personal ones</option>
            <option value="only">Only these</option>
            <option value="except">All, except personal ones and these</option>
          </select>
        </label>
        {mode !== 'all' && (
          <div
            role="group"
            aria-label={`Workspaces of rule ${number}`}
            className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2"
          >
            {listed.map(({ id, name, personal }) => (
              <label key={id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={chosen.includes(id)}
                  onChange={({ target }) =>
                    onChange(choose(mode, toggle(chosen, id, target.checked)))
                  }
                />
                <span className="truncate">
                  {name}
                  {personal && ' (personal)'}
                </span>
              </label>
            ))}
          </div>
        )}
      </div>
      <div className="space-y-2 text-sm">
        <label className="block space-y-1">
          Kinds of files
          <select
            className={select}
            value={kinds ? 'some' : 'any'}
            onChange={({ target }) =>
              onChange({ ...rule, kinds: target.value === 'any' ? null : [] })
            }
          >
            <option value="any">All kinds</option>
            <option value="some">Only these</option>
          </select>
        </label>
        {kinds && (
          <div
            role="group"
            aria-label={`Kinds of files of rule ${number}`}
            className="flex flex-wrap gap-x-4 gap-y-1"
          >
            {storageFileKinds.map((kind) => (
              <label key={kind} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={kinds.includes(kind)}
                  onChange={({ target }) =>
                    onChange({
                      ...rule,
                      kinds: toggle(kinds, kind, target.checked),
                    })
                  }
                />
                {kindLabels[kind]}
              </label>
            ))}
          </div>
        )}
      </div>
      <label className="block space-y-1 text-sm">
        Size in MB, at least
        <Input
          type="number"
          min={0}
          step="any"
          value={minText}
          onChange={({ target }) => {
            setMinText(target.value);
            onChange({
              ...rule,
              minBytes: target.value
                ? Math.round(Number(target.value) * mb)
                : NaN,
            });
          }}
        />
      </label>
      <label className="block space-y-1 text-sm">
        Goes to
        <select
          className={select}
          value={rule.storageId}
          onChange={({ target }) =>
            onChange({ ...rule, storageId: target.value })
          }
        >
          {storages.map(({ id }) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
          <option value={serverStorageId}>Stays on this server</option>
        </select>
      </label>
      <p className="text-sm text-muted-foreground sm:col-span-2">
        {problem ? (
          <span role="alert">{problem}</span>
        ) : fits ? (
          `Of the attachments there are today, ${amountText(fits)} would fit this rule.`
        ) : (
          'Counting the attachments that fit…'
        )}
      </p>
    </div>
  );
};

type Draft = { version: number; rules: { key: string; rule: StorageRule }[] };

const withKeys = (overview: ServerStorageOverview): Draft => ({
  version: overview.version,
  rules: overview.rules.map((rule) => ({ key: nextKey(), rule })),
});

export const StorageRules = ({
  accountId,
  overview,
  onDirty,
  onSaved,
}: {
  accountId: string;
  overview: ServerStorageOverview;
  onDirty: (dirty: boolean) => void;
  onSaved: () => void;
}) => {
  const [draft, setDraft] = useState(() => withKeys(overview));
  const [error, setError] = useState<string>();
  const { mutate, isPending } = useMutation();
  const rules = draft.rules.map(({ rule }) => rule);
  const invalid = rules.some((rule) => findProblem(rule));
  const changed = JSON.stringify(rules) !== JSON.stringify(overview.rules);
  const outdated = overview.version > draft.version;
  // Someone else's change replaces a list that nobody here has touched.
  const [seen, setSeen] = useState(overview);
  if (seen !== overview) {
    setSeen(overview);
    if (outdated && JSON.stringify(rules) === JSON.stringify(seen.rules))
      setDraft(withKeys(overview));
  }
  useEffect(() => onDirty(changed), [changed, onDirty]);

  // Counted once typing has stopped.
  const [counted, setCounted] = useState(rules);
  const wanted = JSON.stringify(rules);
  useEffect(() => {
    const timer = setTimeout(
      () => !invalid && setCounted(JSON.parse(wanted) as StorageRule[]),
      500
    );
    return () => clearTimeout(timer);
  }, [wanted, invalid]);
  const preview = useQuery(
    { type: 'server.storage.preview', accountId, rules: counted },
    { retry: false, enabled: counted.length > 0 }
  );
  const fits = JSON.stringify(counted) === wanted ? preview.data : undefined;

  const target = overview.storages.find(
    ({ movable, registered }) => movable && registered
  );
  const change = (rules: Draft['rules']) => {
    setError(undefined);
    setDraft({ ...draft, rules });
  };
  const move = (from: number, to: number) => {
    const next = [...draft.rules];
    next.splice(to, 0, ...next.splice(from, 1));
    change(next);
  };
  return (
    <div className="space-y-3">
      <div>
        <h4 className="font-medium">Rules</h4>
        <p className="text-sm text-muted-foreground">
          Each new attachment goes by the first rule that fits, from top to
          bottom. If none fits, it stays on this server. A later change does not
          move files that have arrived before.
        </p>
      </div>
      {draft.rules.length === 0 && (
        <p className="text-sm">
          There are no rules, so every attachment stays on this server.
        </p>
      )}
      <ol className="space-y-3">
        {draft.rules.map(({ key, rule }, index) => (
          <li
            key={key}
            aria-label={`Rule ${index + 1}`}
            className="space-y-3 rounded-md border p-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">Rule {index + 1}</span>
              <span className="flex gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Move rule ${index + 1} up`}
                  disabled={index === 0}
                  onClick={() => move(index, index - 1)}
                >
                  <ArrowUp className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Move rule ${index + 1} down`}
                  disabled={index === draft.rules.length - 1}
                  onClick={() => move(index, index + 1)}
                >
                  <ArrowDown className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove rule ${index + 1}`}
                  onClick={() =>
                    change(draft.rules.filter((other) => other.key !== key))
                  }
                >
                  <X className="size-4" />
                </Button>
              </span>
            </div>
            <RuleEditor
              rule={rule}
              number={index + 1}
              overview={overview}
              fits={fits?.rules[index]}
              onChange={(rule) =>
                change(
                  draft.rules.map((other) =>
                    other.key === key ? { key, rule } : other
                  )
                )
              }
            />
          </li>
        ))}
      </ol>
      {draft.rules.length > 0 && fits && (
        <p className="text-sm text-muted-foreground">
          {amountText(fits.unmatched)} would fit no rule. These counts only show
          how far the rules reach. Files that are already here are not moved.
        </p>
      )}
      {preview.isError && (
        <p role="alert" className="text-sm">
          Could not count the attachments that fit.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={!target || draft.rules.length >= 50}
          onClick={() =>
            change([
              ...draft.rules,
              { key: nextKey(), rule: newRule(target!.id) },
            ])
          }
        >
          Add rule
        </Button>
        <Button
          disabled={isPending || !changed || invalid || outdated}
          onClick={() =>
            void mutate({
              input: {
                type: 'server.storage.change',
                operation: 'save',
                accountId,
                enabled: overview.enabled,
                rules,
                expectedVersion: draft.version,
              },
              onSuccess: () => {
                // What the server gave this change.
                setDraft({ ...draft, version: draft.version + 1 });
                setError(undefined);
                onSaved();
              },
              onError: ({ message }) => {
                setError(message);
                onSaved();
              },
            })
          }
        >
          Save rules
        </Button>
        {changed && (
          <Button
            variant="ghost"
            onClick={() => {
              setError(undefined);
              setDraft(withKeys(overview));
            }}
          >
            Discard changes
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        outdated &&
        changed &&
        !isPending && (
          <p role="alert">
            These settings were changed elsewhere. Discard your changes to see
            them.
          </p>
        )
      )}
    </div>
  );
};
