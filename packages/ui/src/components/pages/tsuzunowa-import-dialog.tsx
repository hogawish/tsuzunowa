import { useEffect, useMemo, useRef, useState } from 'react';

import type { LocalDatabaseNode, User } from '@colanode/client/types';
import { TsuzunowaNotes } from '@colanode/ui/components/pages/tsuzunowa-notes';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  applyTransfer,
  type ImportFailure,
  type ImportResult,
} from '@colanode/ui/lib/transfer/apply';
import { findLocalNodes, matchPeople } from '@colanode/ui/lib/transfer/client';
import {
  formatMegabytes,
  transferLimits,
} from '@colanode/ui/lib/transfer/format';
import {
  countMissingColumns,
  countTransfer,
  describeCounts,
  summarizeNotes,
} from '@colanode/ui/lib/transfer/messages';
import {
  outsideReferences,
  planTransfer,
  previewBodies,
} from '@colanode/ui/lib/transfer/plan';
import {
  readTransfer,
  type TransferArchive,
} from '@colanode/ui/lib/transfer/read';

type Opened = {
  archive: TransferArchive;
  existing: ReadonlySet<string>;
  users: User[];
};

const failureText = ({ part, name, item }: ImportFailure) => {
  switch (part) {
    case 'attachment':
      return `Attachment “${name}” of “${item}”`;
    case 'view':
      return `View “${name}” of “${item}”`;
    case 'cover':
      return `Cover of “${item}”`;
    case 'body':
      return `Text of “${item}”`;
    default:
      return `“${name}”`;
  }
};

const saveReport = (result: ImportResult) => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(result, null, 2) + '\n'], {
      type: 'application/json',
    })
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = 'tsuzunowa-import-report.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
};

export const TsuzunowaImportDialog = ({
  parentId,
  database,
  onClose,
}: {
  parentId: string;
  /** The database it was opened from, which can take the rows of the file. */
  database?: LocalDatabaseNode;
  onClose: () => void;
}) => {
  const { userId, accountId, workspaceId } = useWorkspace();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [people, setPeople] = useState<Map<string, string | null>>(new Map());
  const [addRows, setAddRows] = useState(true);
  const [addOptions, setAddOptions] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [root, setRoot] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const busy = status !== null;
  const started = root !== null || result !== null;

  const holdsDatabase = opened?.archive.manifest.nodes[0]!.kind === 'database';
  const into = holdsDatabase && addRows ? database : undefined;
  const makePlan = (addMissing: boolean) =>
    opened &&
    planTransfer(opened.archive.manifest, {
      parentId,
      workspaceId,
      people,
      existing: opened.existing,
      ...(into && {
        into: { id: into.id, fields: into.fields, addOptions: addMissing },
      }),
    });
  // By the id of the database and not its content: adding options changes it
  // while the plan is being carried out.
  const plan = useMemo(
    () => makePlan(addOptions),
    [opened, parentId, workspaceId, people, into?.id, addOptions]
  );
  const missingOptions = useMemo(
    () =>
      Object.values(makePlan(true)?.into?.options ?? {})
        .flat()
        .map((option) => option.name),
    [opened, into?.id]
  );
  // Choosing a person changes no body, so these are worked out once a file.
  const bodyNotes = useMemo(
    () => (plan ? previewBodies(plan) : []),
    [opened, into?.id]
  );
  const missingColumns = countMissingColumns(plan?.notes ?? []);
  const notes = useMemo(
    () => summarizeNotes([...(plan?.notes ?? []), ...bodyNotes]),
    [plan, bodyNotes]
  );

  const open = async (file: File | undefined) => {
    setOpened(null);
    setError(null);
    if (!file) return;
    setStatus('Checking the file…');
    try {
      const limit = transferLimits.fileBytes + transferLimits.manifestBytes;
      if (file.size > limit)
        throw new Error(
          `This file is ${formatMegabytes(file.size)}. The limit is ${formatMegabytes(limit)}.`
        );
      const archive = readTransfer(new Uint8Array(await file.arrayBuffer()));
      const { manifest } = archive;
      const [found, users] = await Promise.all([
        findLocalNodes(userId, outsideReferences(manifest)),
        manifest.people.length > 0
          ? window.colanode.executeQuery({ type: 'user.list', userId })
          : [],
      ]);
      setPeople(matchPeople(manifest.people, users));
      setOpened({
        archive,
        users,
        existing: new Set(found.map((node) => node.id)),
      });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'The file could not be read.'
      );
    } finally {
      setStatus(null);
    }
  };

  const start = async () => {
    if (!opened || !plan) return;
    const controller = new AbortController();
    running.current = controller;
    setError(null);
    setStatus('Importing…');
    try {
      setResult(
        await applyTransfer(opened.archive, plan, {
          userId,
          accountId,
          signal: controller.signal,
          onRoot: setRoot,
          onProgress: (done, total) =>
            setStatus(`Importing… ${done} / ${total} pages and rows`),
        })
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Import failed.');
    } finally {
      running.current = null;
      setStatus(null);
    }
  };

  const manifest = opened?.archive.manifest;
  const counts = manifest && countTransfer(manifest);
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value && !busy) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90vh] overflow-y-auto text-sm"
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Import from Tsuzunowa</DialogTitle>
          <DialogDescription>
            Choose a Tsuzunowa file, made with Export page or from the selected
            rows of a table. Everything in it is created anew; no page or row
            that exists is changed. You become the author of everything in it,
            and roles, sharing, comments and history do not come along.
          </DialogDescription>
        </DialogHeader>
        <input
          aria-label="Tsuzunowa file"
          type="file"
          accept=".zip,application/zip"
          disabled={busy || started}
          onChange={(event) => void open(event.target.files?.[0])}
        />
        {manifest && counts && (
          <div className="space-y-3">
            <p>
              <span className="font-medium">
                {manifest.nodes[0]!.name || 'Untitled'}
              </span>
              <br />
              {describeCounts(counts)}
              {counts.fileBytes > 0 &&
                ` (${formatMegabytes(counts.fileBytes)})`}
            </p>
            {!started && holdsDatabase && database && (
              <fieldset className="space-y-1">
                <legend className="font-medium">Where the rows go</legend>
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="destination"
                    className="mt-1"
                    checked={addRows}
                    disabled={busy}
                    onChange={() => setAddRows(true)}
                  />
                  Add them to {database.name || 'Untitled'}
                </label>
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="destination"
                    className="mt-1"
                    checked={!addRows}
                    disabled={busy}
                    onChange={() => setAddRows(false)}
                  />
                  Create a new database next to it
                </label>
              </fieldset>
            )}
            {!started && holdsDatabase && !database && (
              <p className="text-muted-foreground">
                A new database is created here. To add the rows to one you
                already have, choose Import from Tsuzunowa in the settings of
                that database.
              </p>
            )}
            {!started && into && (
              <div className="space-y-1">
                <p className="text-muted-foreground">
                  A column is filled when it has the same name and type. Columns
                  and views stay as they are. Importing the same file twice adds
                  the rows twice.
                </p>
                {missingColumns.length > 0 && (
                  <div>
                    <p className="font-medium">
                      Columns without a match ({missingColumns.length})
                    </p>
                    <ul className="max-h-32 list-disc overflow-auto pl-5 text-muted-foreground">
                      {missingColumns.map(({ name, rows }) => (
                        <li key={name}>
                          {name}: {rows.toLocaleString('en')}{' '}
                          {rows === 1 ? 'value' : 'values'} left out
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {missingOptions.length > 0 &&
                  (into.locked ? (
                    <p className="text-muted-foreground">
                      The database is locked, so these options are not added:{' '}
                      {missingOptions.join(', ')}
                    </p>
                  ) : (
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={addOptions}
                        disabled={busy}
                        onChange={(event) =>
                          setAddOptions(event.target.checked)
                        }
                      />
                      <span>
                        Add the options it does not have:{' '}
                        {missingOptions.join(', ')}
                      </span>
                    </label>
                  ))}
              </div>
            )}
            {!started && manifest.people.length > 0 && (
              <fieldset className="space-y-1">
                <legend className="font-medium">People</legend>
                <p className="text-muted-foreground">
                  Check who each person in the file is in this workspace.
                </p>
                <div className="max-h-48 space-y-1 overflow-auto">
                  {manifest.people.map((person) => (
                    <label
                      key={person.id}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="min-w-0 truncate">
                        {person.name}
                        {person.email && ` (${person.email})`}
                      </span>
                      <select
                        className="h-8 w-1/2 shrink-0 rounded border bg-background px-2"
                        aria-label={`Person for ${person.name}`}
                        disabled={busy}
                        value={people.get(person.id) ?? ''}
                        onChange={(event) =>
                          setPeople(
                            new Map(people).set(
                              person.id,
                              event.target.value || null
                            )
                          )
                        }
                      >
                        <option value="">
                          {into ? 'Leave out' : 'Keep the name as text'}
                        </option>
                        {opened.users.map((user) => (
                          <option key={user.id} value={user.id}>
                            {user.name} ({user.email})
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {!result && (
              <TsuzunowaNotes title="Will be different here" notes={notes} />
            )}
            {!started && (
              <Button disabled={busy} onClick={() => void start()}>
                {into ? 'Add the rows' : 'Import as new pages'}
              </Button>
            )}
          </div>
        )}
        {status && (
          <div className="flex items-center gap-2">
            <p role="status">{status}</p>
            {running.current && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => running.current?.abort()}
              >
                Stop
              </Button>
            )}
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {result && (
          <div className="space-y-3">
            <p role="status">
              {result.failures.length === 0 && result.notTried === 0
                ? 'Everything was imported.'
                : 'Not everything was imported.'}{' '}
              Created: {describeCounts(result.created)}.
              {result.notTried > 0 &&
                ` Stopped before ${result.notTried.toLocaleString('en')} pages and rows.`}
            </p>
            {result.failures.length > 0 && (
              <div role="alert" className="space-y-1">
                <p className="font-medium">
                  Not imported ({result.failures.length.toLocaleString('en')})
                </p>
                <ul className="max-h-48 list-disc overflow-auto pl-5">
                  {result.failures.slice(0, 100).map((failure, position) => (
                    <li key={position}>
                      {failureText(failure)}: {failure.reason}
                    </li>
                  ))}
                  {result.failures.length > 100 && (
                    <li>The report has the rest.</li>
                  )}
                </ul>
                <p>
                  What did arrive is kept. Importing again makes a second copy.
                </p>
              </div>
            )}
            <TsuzunowaNotes
              title="Different from the original"
              notes={summarizeNotes([...(plan?.notes ?? []), ...result.notes])}
            />
            <Button
              variant="outline"
              onClick={() =>
                saveReport({
                  ...result,
                  notes: [...(plan?.notes ?? []), ...result.notes],
                })
              }
            >
              Download report
            </Button>
          </div>
        )}
        {root && !busy && (
          <p>
            <a className="underline" href={`/${workspaceId}/${root}`}>
              {plan?.into ? 'Open the database' : 'Open imported page'}
            </a>
            {' · Saved on this device; keep the tab open until it has synced.'}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
};
