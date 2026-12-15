import { useState } from 'react';

import type {
  DocumentHistoryBlock,
  DocumentHistoryChange,
  DocumentHistoryVersion,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const DocumentHistoryDialog = ({ nodeId }: { nodeId: string }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        History
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Body history</DialogTitle>
            <DialogDescription>
              Compare body versions saved in the last 30 days. Titles and
              database fields are excluded.
            </DialogDescription>
          </DialogHeader>
          {open && <HistoryBody key={nodeId} nodeId={nodeId} />}
        </DialogContent>
      </Dialog>
    </>
  );
};

const HistoryBody = ({ nodeId }: { nodeId: string }) => {
  const { userId } = useWorkspace();
  const [versions, setVersions] = useState<DocumentHistoryVersion[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('current');
  const [changes, setChanges] = useState<DocumentHistoryChange[] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const request = async (
    selection: { before?: string } | { from: string; to: string }
  ) => {
    setBusy(true);
    setError(false);
    setChanges(null);
    try {
      const data = await window.colanode.executeQuery({
        type: 'document.history',
        userId,
        nodeId,
        selection,
      });
      if (!data) throw new Error('History unavailable');
      if (data.comparison === null) {
        setVersions((previous) =>
          'before' in selection && selection.before
            ? [...previous, ...data.versions]
            : data.versions
        );
        setNextCursor(data.nextCursor);
        setLoaded(true);
        setFrom((current) => current || data.versions[0]?.revision || '');
      } else {
        setChanges(data.comparison);
      }
    } catch {
      setError(true);
      setVersions([]);
      setNextCursor(null);
      setLoaded(false);
      setFrom('');
      setTo('current');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {error && (
        <p role="alert">History is unavailable. Check access or try again.</p>
      )}
      {!loaded && (
        <Button disabled={busy} onClick={() => void request({})}>
          {busy ? 'Loading…' : 'Load versions'}
        </Button>
      )}
      {loaded && versions.length === 0 && <p>No saved versions yet.</p>}
      {versions.length > 0 && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && from && from !== to) void request({ from, to });
          }}
        >
          <VersionSelect
            label="From"
            value={from}
            versions={versions}
            disabled={busy}
            onChange={(value) => {
              setFrom(value);
              setChanges(null);
            }}
          />
          <VersionSelect
            label="To"
            value={to}
            versions={versions}
            disabled={busy}
            onChange={(value) => {
              setTo(value);
              setChanges(null);
            }}
            current
          />
          <Button type="submit" disabled={busy || !from || from === to}>
            Compare
          </Button>
          {nextCursor && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void request({ before: nextCursor })}
            >
              Load older versions
            </Button>
          )}
        </form>
      )}
      {changes?.length === 0 && <p>No changes between these versions.</p>}
      {changes && changes.length > 0 && (
        <ul className="space-y-2">
          {changes.map((change) => (
            <li key={change.id} className="rounded border p-3">
              <p className="font-medium capitalize">{change.kind}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <BlockText label="Before" block={change.before} />
                <BlockText label="After" block={change.after} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
};

const VersionSelect = ({
  label,
  value,
  versions,
  disabled,
  onChange,
  current,
}: {
  label: string;
  value: string;
  versions: DocumentHistoryVersion[];
  disabled: boolean;
  onChange: (value: string) => void;
  current?: boolean;
}) => (
  <label className="grid gap-1 text-sm">
    {label}
    <select
      className="rounded border bg-background p-2"
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      {current && <option value="current">Current body</option>}
      {versions.map((version) => (
        <option key={version.revision} value={version.revision}>
          {new Date(version.capturedAt).toLocaleString()}
        </option>
      ))}
    </select>
  </label>
);

const BlockText = ({
  label,
  block,
}: {
  label: string;
  block: DocumentHistoryBlock | null;
}) => (
  <div className="min-w-0 text-sm">
    <p className="text-muted-foreground">{label}</p>
    <p className="whitespace-pre-wrap break-words">
      {block ? block.text || `[${block.type}]` : '—'}
    </p>
  </div>
);
