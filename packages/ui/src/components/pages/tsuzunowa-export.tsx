import { useEffect, useMemo, useRef, useState } from 'react';

import { canSeeEmailAddresses } from '@colanode/core';
import { TsuzunowaNotes } from '@colanode/ui/components/pages/tsuzunowa-notes';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { exportFilename } from '@colanode/ui/lib/notion-page-export';
import { createExportReader } from '@colanode/ui/lib/transfer/client';
import {
  collectTransfer,
  writeTransfer,
  type TransferDraft,
} from '@colanode/ui/lib/transfer/collect';
import {
  formatMegabytes,
  type TransferNote,
} from '@colanode/ui/lib/transfer/format';
import {
  countTransfer,
  describeCounts,
  summarizeNotes,
} from '@colanode/ui/lib/transfer/messages';

const download = (blob: Blob, title: string) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${exportFilename(title)}.tsuzunowa.zip`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

/** Writes a page or database to a file another workspace can bring back. */
export const TsuzunowaExport = ({
  nodeId,
  rows,
  title,
  disabled,
  onBusy,
}: {
  nodeId: string;
  /** Takes only these rows of the database. */
  rows?: readonly string[];
  title: string;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
}) => {
  const { userId, accountId, workspaceId, role } = useWorkspace();
  const canIncludeEmails = canSeeEmailAddresses(role);
  const [waiting, setWaiting] = useState<string | null>(null);
  const reader = useMemo(
    () => createExportReader(userId, accountId, setWaiting),
    [userId, accountId]
  );
  const [draft, setDraft] = useState<TransferDraft | null>(null);
  const [notes, setNotes] = useState<TransferNote[]>([]);
  const [includeEmails, setIncludeEmails] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const running = useRef<AbortController | null>(null);
  // The same component may go on to show another page.
  useEffect(() => () => running.current?.abort(), [nodeId]);

  const run = async (
    label: string,
    work: (signal: AbortSignal) => Promise<void>
  ) => {
    const controller = new AbortController();
    running.current = controller;
    setError(null);
    setSaved(false);
    setStatus(label);
    onBusy(true);
    try {
      await work(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : 'Export failed.');
    } finally {
      running.current = null;
      setStatus(null);
      onBusy(false);
    }
  };

  const check = () =>
    run('Reading…', async (signal) => {
      setDraft(null);
      const collected = await collectTransfer(nodeId, {
        ...reader,
        rows,
        source: { origin: window.location.origin, workspaceId },
        signal,
        onProgress: (count) =>
          setStatus(`Reading… ${count.toLocaleString('en')} pages and rows`),
      });
      setDraft(collected);
      setNotes(collected.manifest.notes);
    });

  const save = () =>
    draft &&
    run('Writing the file…', async (signal) => {
      const result = await writeTransfer(draft, {
        ...reader,
        includeEmails: canIncludeEmails && includeEmails,
        signal,
        onProgress: (done, total) =>
          setStatus(`Loading attachments… ${done} / ${total}`),
      });
      setNotes(result.notes);
      download(result.blob, title);
      setSaved(true);
    });

  const names = useMemo(
    () => new Map(draft?.manifest.nodes.map((node) => [node.id, node.name])),
    [draft]
  );
  const people = draft?.manifest.people ?? [];
  const busy = status !== null;

  return (
    <section
      aria-label="Tsuzunowa file"
      className="space-y-3 border-t pt-3 text-sm"
    >
      <div className="space-y-1">
        <p className="font-medium">Tsuzunowa file</p>
        <p className="text-muted-foreground">
          {rows
            ? 'One file with the selected rows, their bodies, attachments and the pages in them, and the columns and views of this database. '
            : 'One file with this and everything below it. '}
          Bring it back in any Tsuzunowa workspace with “Import from Tsuzunowa”.
          It holds what the server has, so wait for edits to sync first. Roles,
          sharing, comments and history are not included, nor is who created
          something and when. The server may take only about a hundred requests
          a minute, so a large export pauses now and then; keep this open.
        </p>
      </div>
      {draft && (
        <div className="space-y-2">
          <p>
            {describeCounts(countTransfer(draft.manifest))}
            {draft.fileBytes > 0 && ` (${formatMegabytes(draft.fileBytes)})`}
          </p>
          <TsuzunowaNotes
            title="Not in the file"
            notes={summarizeNotes(
              notes.map(({ nodeId: id, ...note }) => ({
                ...note,
                item: id && names.get(id),
              }))
            )}
          />
          {people.length > 0 && (
            <div className="space-y-1">
              <p className="text-muted-foreground">
                The file holds the names of {people.length}{' '}
                {people.length === 1 ? 'person' : 'people'} that columns or
                filters refer to.
              </p>
              {canIncludeEmails && (
                <label className="flex items-start gap-2">
                  <Checkbox
                    checked={includeEmails}
                    disabled={busy || disabled}
                    onCheckedChange={(value) =>
                      setIncludeEmails(value === true)
                    }
                  />
                  Also put their email addresses in the file, so they can be
                  recognised in another workspace
                </label>
              )}
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant={draft ? 'outline' : 'default'}
          disabled={busy || disabled}
          onClick={() => void check()}
        >
          {draft ? 'Check again' : 'Check what will be exported'}
        </Button>
        {draft && (
          <Button disabled={busy || disabled} onClick={() => void save()}>
            Download Tsuzunowa file
          </Button>
        )}
        {busy && (
          <Button variant="ghost" onClick={() => running.current?.abort()}>
            Stop
          </Button>
        )}
      </div>
      {status && <p role="status">{waiting ?? status}</p>}
      {saved && <p role="status">The file was downloaded.</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
};
