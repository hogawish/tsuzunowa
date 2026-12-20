import { useCallback, useEffect, useState } from 'react';

import type { NotionSyncTarget } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const WorkspaceNotionSyncSettings = () => {
  const { userId } = useWorkspace();
  const [enabled, setEnabled] = useState(true),
    [interval, setInterval] = useState(300);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [targets, setTargets] = useState<NotionSyncTarget[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [storage, setStorage] = useState<
    Record<string, { rows: number; bytes: number }>
  >({});
  const loadTargets = useCallback(
    async (after?: string) => {
      const r = await window.colanode.executeMutation({
        type: 'notion.migration',
        userId,
        action: 'sync.targets',
        after,
      });
      if (!r.success) throw Error(r.error.message);
      setTargets(r.output.targets ?? []);
      setCursor(r.output.nextCursor ?? null);
    },
    [userId]
  );
  useEffect(() => {
    void window.colanode
      .executeMutation({
        type: 'notion.migration',
        userId,
        action: 'sync.settings',
      })
      .then((r) => {
        if (!r.success) {
          setError(r.error.message);
          return;
        }
        setEnabled(r.output.enabled ?? true);
        setInterval(r.output.intervalSeconds ?? 300);
        setLoaded(true);
      });
  }, [userId]);
  useEffect(() => {
    void loadTargets().catch(() => setError('Could not load sync setups.'));
  }, [loadTargets]);
  return (
    <section className="space-y-3 border-t pt-4">
      <h2 className="text-lg font-semibold">Notion automatic field sync</h2>
      <p className="text-sm">
        Applies only to databases with a saved baseline and automatic sync
        enabled. Workspace pause stops automatic runs; the approved execution
        user can still sync manually. New setups start OFF.
      </p>
      <label className="flex gap-2">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          disabled={busy || !loaded}
        />
        Enable Workspace automatic sync
      </label>
      <label className="block">
        Interval in seconds (300 = 5 minutes)
        <Input
          type="number"
          min={60}
          max={86400}
          value={interval}
          onChange={(e) => setInterval(Number(e.target.value))}
          disabled={busy || !loaded}
        />
      </label>
      <Button
        disabled={
          busy ||
          !loaded ||
          !Number.isInteger(interval) ||
          interval < 60 ||
          interval > 86400
        }
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            const r = await window.colanode.executeMutation({
              type: 'notion.migration',
              userId,
              action: 'sync.settings.update',
              settings: { enabled, intervalSeconds: interval },
            });
            if (!r.success) throw Error(r.error.message);
          } catch (cause) {
            setError(
              cause instanceof Error
                ? cause.message
                : 'Settings could not be saved.'
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        Save sync settings
      </Button>
      <h3 className="font-medium">Saved sync baselines</h3>
      <p className="text-sm">
        Retained without expiry. Inspect and remove setups here, including
        databases that were deleted. Removing a setup stops its sync and deletes
        its live bindings/baseline hashes; imported content and saved migration
        records remain. Saved reports are managed separately in Migration
        storage.
      </p>
      {targets.map((t) => (
        <div
          key={t.databaseId}
          className="space-y-2 rounded border p-2 text-sm"
        >
          <p>
            Database {t.databaseId} · {t.policy} · {t.status ?? 'not started'}
          </p>
          <a
            className="underline"
            href={'https://www.notion.so/' + t.sourceDatabaseId}
            target="_blank"
            rel="noreferrer"
          >
            Open Notion source
          </a>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  const r = await window.colanode.executeMutation({
                    type: 'notion.migration',
                    userId,
                    action: 'sync.storage',
                    databaseId: t.databaseId,
                  });
                  if (!r.success) throw Error(r.error.message);
                  if (r.output.storage)
                    setStorage((old) => ({
                      ...old,
                      [t.databaseId]: r.output.storage!,
                    }));
                } catch (cause) {
                  setError(
                    cause instanceof Error
                      ? cause.message
                      : 'Inspection failed.'
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              Inspect baseline storage
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={async () => {
                if (
                  !window.confirm(
                    'Stop this sync and remove its setup, live bindings and baseline hashes? Imported content and saved migration records remain.'
                  )
                )
                  return;
                setBusy(true);
                setError('');
                try {
                  const r = await window.colanode.executeMutation({
                    type: 'notion.migration',
                    userId,
                    action: 'sync.unlink',
                    databaseId: t.databaseId,
                  });
                  if (!r.success) throw Error(r.error.message);
                  await loadTargets();
                } catch (cause) {
                  setError(
                    cause instanceof Error ? cause.message : 'Removal failed.'
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              Stop and remove setup…
            </Button>
          </div>
          {storage[t.databaseId] && (
            <p>
              {storage[t.databaseId]!.rows} row bindings ·{' '}
              {(storage[t.databaseId]!.bytes / 1024).toFixed(1)} KiB of entry
              data (excluding database indexes).
            </p>
          )}
        </div>
      ))}
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            void loadTargets().catch(() => setError('Refresh failed.'))
          }
        >
          Refresh setups
        </Button>
        {cursor && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void loadTargets(cursor).catch(() =>
                setError('Loading setups failed.')
              )
            }
          >
            Next setups
          </Button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
};
