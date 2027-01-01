import { useEffect, useMemo, useRef, useState } from 'react';

import type { LocalDatabaseNode, User } from '@colanode/client/types';
import { NodeLink } from '@colanode/ui/components/nodes/node-link';
import { TsuzunowaNotes } from '@colanode/ui/components/pages/tsuzunowa-notes';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  applyTransfer,
  ColumnsChangedError,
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
import { convertOneNote } from '@colanode/ui/lib/transfer/onenote';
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
  oneNote = false,
  parentId,
  database,
  onClose,
}: {
  oneNote?: boolean;
  parentId: string;
  /** The database it was opened from, which can take the rows of the file. */
  database?: LocalDatabaseNode;
  onClose: () => void;
}) => {
  const { userId, accountId, workspaceId } = useWorkspace();
  const hasServer = useHasServer();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [people, setPeople] = useState<Map<string, string | null>>(new Map());
  const [addRows, setAddRows] = useState(true);
  const [addOptions, setAddOptions] = useState(false);
  const [columns, setColumns] = useState<Map<string, string>>(new Map());
  const [fields, setFields] = useState(database?.fields);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [root, setRoot] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const busy = status !== null;
  const started = root !== null || result !== null;
  // The preview follows the columns until the import starts. After that the
  // import itself changes them, by adding options.
  const latestFields = JSON.stringify(database?.fields);
  useEffect(() => {
    if (!running.current && !started) setFields(database?.fields);
  }, [latestFields]);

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
        into: {
          id: into.id,
          fields: fields ?? into.fields,
          addOptions: addMissing,
          columns,
        },
      }),
    });
  const plan = useMemo(
    () => makePlan(addOptions),
    [
      opened,
      parentId,
      workspaceId,
      people,
      into?.id,
      addOptions,
      fields,
      columns,
    ]
  );
  const missingOptions = useMemo(
    () =>
      Object.values(makePlan(true)?.into?.options ?? {})
        .flat()
        .map((option) => option.name),
    [opened, into?.id, fields, columns]
  );
  // Choosing a person changes no body, so these are worked out once a file.
  const bodyNotes = useMemo(
    () => (plan ? previewBodies(plan) : []),
    [opened, into?.id]
  );
  const ambiguous = plan?.into?.ambiguous ?? [];
  const missingColumns = countMissingColumns(plan?.notes ?? []);
  const notes = useMemo(
    () =>
      summarizeNotes(
        [...(plan?.notes ?? []), ...bodyNotes],
        oneNote
          ? {
              'source-content-omitted':
                'Some OneNote sections or content were skipped. Check the details before importing.',
            }
          : {}
      ),
    [plan, bodyNotes, oneNote]
  );

  const open = async (file: File | Uint8Array | undefined) => {
    setOpened(null);
    setColumns(new Map());
    setError(null);
    if (!file) return;
    setStatus('Checking the file…');
    try {
      const limit = transferLimits.fileBytes + transferLimits.manifestBytes;
      if (!(file instanceof Uint8Array) && file.size > limit)
        throw new Error(
          `This file is ${formatMegabytes(file.size)}. The limit is ${formatMegabytes(limit)}.`
        );
      const archive = readTransfer(
        file instanceof Uint8Array
          ? file
          : new Uint8Array(await file.arrayBuffer())
      );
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

  const convert = async (folder: boolean) => {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setError(null);
    try {
      const bytes = await convertOneNote(folder, controller.signal, setStatus);
      running.current = null;
      if (bytes && !controller.signal.aborted) await open(bytes);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      running.current = null;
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
      if (cause instanceof ColumnsChangedError) setFields(cause.fields);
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
          <DialogTitle>
            {oneNote ? 'Import from OneNote' : 'Import from Tsuzunowa'}
          </DialogTitle>
          <DialogDescription>
            {oneNote ? (
              <>
                Choose an exported notebook. Conversion runs on this device.{' '}
                <a
                  className="underline"
                  href="https://github.com/hogawish/tsuzunowa/blob/main/docs/onenote-import.md"
                  target="_blank"
                  rel="noreferrer"
                >
                  How to export from OneNote
                </a>
              </>
            ) : (
              <>
                Choose a Tsuzunowa file, made with Export page or from the
                selected rows of a table. Everything in it is created anew; no
                page or row that exists is changed. You become the author of
                everything in it, and roles, sharing, comments and history do
                not come along.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        {oneNote ? (
          !opened &&
          !busy && (
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => void convert(false)}>
                Choose ZIP
              </Button>
              <Button variant="outline" onClick={() => void convert(true)}>
                Choose folder
              </Button>
            </div>
          )
        ) : (
          <input
            aria-label="Tsuzunowa file"
            type="file"
            accept=".zip,application/zip"
            disabled={busy || started}
            onChange={(event) => void open(event.target.files?.[0])}
          />
        )}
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
                {ambiguous.length > 0 && (
                  <fieldset className="space-y-1">
                    <legend className="font-medium">
                      Columns whose name is there more than once (
                      {ambiguous.length})
                    </legend>
                    <p className="text-muted-foreground">
                      Choose where each one goes. Columns are counted after the
                      name, in the order of the database. If you cannot tell
                      them apart, rename one in the database first.
                    </p>
                    <div className="max-h-48 space-y-1 overflow-auto">
                      {ambiguous.map((column) => (
                        <label
                          key={column.id}
                          className="flex items-center justify-between gap-2"
                        >
                          <span className="min-w-0">
                            {column.name} (column {column.position} of the file)
                            <span className="block truncate text-muted-foreground">
                              {column.rows.toLocaleString('en')}{' '}
                              {column.rows === 1 ? 'value' : 'values'}
                              {column.example &&
                                `, such as “${column.example}”`}
                            </span>
                          </span>
                          <select
                            className="h-8 w-1/2 shrink-0 rounded border bg-background px-2"
                            aria-label={`Column for ${column.name}, column ${column.position} of the file`}
                            disabled={busy}
                            value={column.chosen ?? ''}
                            onChange={(event) => {
                              const next = new Map(columns);
                              if (event.target.value)
                                next.set(column.id, event.target.value);
                              else next.delete(column.id);
                              setColumns(next);
                            }}
                          >
                            <option value="">Leave out</option>
                            {column.candidates.map((candidate) => (
                              <option
                                key={candidate.id}
                                value={candidate.id}
                                disabled={ambiguous.some(
                                  (other) =>
                                    other !== column &&
                                    other.chosen === candidate.id
                                )}
                              >
                                {candidate.name} (column {candidate.position})
                              </option>
                            ))}
                          </select>
                        </label>
                      ))}
                    </div>
                  </fieldset>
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
                            {user.name}
                            {user.email && ` (${user.email})`}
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
            {result.stopped && <p role="alert">{result.stopped}</p>}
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
            <NodeLink nodeId={root} className="underline" onOpen={onClose}>
              {plan?.into ? 'Open the database' : 'Open imported page'}
            </NodeLink>
            {hasServer
              ? ' · Saved on this device; keep the tab open until it has synced.'
              : ' · Saved.'}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
};
