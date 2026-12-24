import { useEffect, useMemo, useRef, useState } from 'react';

import type { User } from '@colanode/client/types';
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
  onClose,
}: {
  parentId: string;
  onClose: () => void;
}) => {
  const { userId, accountId, workspaceId } = useWorkspace();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [people, setPeople] = useState<Map<string, string | null>>(new Map());
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [root, setRoot] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const busy = status !== null;
  const started = root !== null || result !== null;

  const plan = useMemo(
    () =>
      opened &&
      planTransfer(opened.archive.manifest, {
        parentId,
        workspaceId,
        people,
        existing: opened.existing,
      }),
    [opened, parentId, workspaceId, people]
  );
  // Choosing a person changes no body, so these are worked out once a file.
  const bodyNotes = useMemo(() => (plan ? previewBodies(plan) : []), [opened]);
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
            Choose a file made with Export page → Tsuzunowa file. It is created
            here as new pages; nothing that exists is changed. You become the
            author of everything in it, and roles, sharing, comments and history
            do not come along.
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
                        <option value="">Keep the name as text</option>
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
                Import as new pages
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
              Open imported page
            </a>
            {' · Saved on this device; keep the tab open until it has synced.'}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
};
