import { useCallback, useEffect, useRef, useState } from 'react';

import type { NotionMigrationInput } from '@colanode/client/mutations';
import {
  hasWorkspaceRole,
  type MigrationRun,
  type NotionSyncTarget,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const DatabaseNotionSync = () => {
  const { userId, role } = useWorkspace();
  const admin = hasWorkspaceRole(role, 'admin');
  const [approved, setApproved] = useState(false);
  const db = useDatabase();
  const [target, setTarget] = useState<NotionSyncTarget | null>(null);
  const [runs, setRuns] = useState<MigrationRun[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [expanded, setExpanded] = useState(false);
  const [workspaceEnabled, setWorkspaceEnabled] = useState(true);
  const [storage, setStorage] = useState<{
    rows: number;
    bytes: number;
  } | null>(null);
  const editable = db.canEdit && !db.isLocked;
  const identity = userId + ':' + db.id;
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const call = useCallback(async (input: NotionMigrationInput) => {
    const r = await window.colanode.executeMutation(input);
    if (!r.success) throw Error(r.error.message);
    return r.output;
  }, []);
  const refresh = useCallback(async () => {
    const r = await call({
      type: 'notion.migration',
      userId,
      action: 'sync.target',
      databaseId: db.id,
    });
    if (currentIdentity.current !== identity) return;
    setTarget(r.target ?? null);
    const s = await call({
      type: 'notion.migration',
      userId,
      action: 'sync.settings',
    });
    if (currentIdentity.current !== identity) return;
    setWorkspaceEnabled(s.enabled ?? true);
    if (!r.target) {
      const list = await call({
        type: 'notion.migration',
        userId,
        action: 'runs',
        databaseId: db.id,
        completedEnrich: true,
      });
      if (currentIdentity.current !== identity) return;
      const completed = (list.runs ?? []).filter(
        (r) => r.kind === 'enrich' && r.status === 'completed'
      );
      setRuns(completed);
      setSelected((old) => old || completed[0]?.id || '');
    }
  }, [call, userId, db.id, identity]);
  useEffect(() => {
    setTarget(null);
    setRuns([]);
    setSelected('');
    setExpanded(false);
    setError('');
    setStorage(null);
    setApproved(false);
  }, [identity]);
  useEffect(() => {
    if (!editable) return;
    void refresh().catch(() => setError('Could not load Notion sync status.'));
    const timer = setInterval(
      () => void refresh().catch(() => {}),
      target?.databaseId ? 5000 : 30000
    );
    return () => clearInterval(timer);
  }, [refresh, editable, target?.databaseId]);
  if (!editable) return null;
  const act = async (action: NotionMigrationInput) => {
    setBusy(true);
    setError('');
    try {
      const output = await call(action);
      if (output.storage) setStorage(output.storage);
      if (output.reportUrl) {
        const a = document.createElement('a');
        a.href = output.reportUrl;
        a.download = 'migration-report.sync.json';
        a.click();
      }
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sync request failed.');
    } finally {
      setBusy(false);
    }
  };
  if (!target && !runs.length) return null;
  if (!target)
    return (
      <section className="border-b p-2 text-sm">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setExpanded(!expanded)}
        >
          Set up Notion field sync
        </Button>
        {expanded && (
          <div className="space-y-2 p-2">
            <p>
              Choose a completed Notion enrichment for this database. The first
              run only saves source/destination baselines and makes no database
              edits. Automatic sync starts OFF.
            </p>
            <p>
              Existing row titles, CSV text, People and select/status values are
              supported. Bodies, attachments, new rows/pages, views and parent
              moves are not synchronized in this version.
            </p>
            <label>
              Verified enrichment
              <select
                aria-label="Verified enrichment for sync"
                value={selected}
                onChange={(e) => setSelected(e.target.value)}
              >
                <option value="">Choose a completed enrichment</option>
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.createdAt} · {r.id}
                  </option>
                ))}
              </select>
            </label>
            {selected && (
              <p>
                Source database:{' '}
                {runs.find((run) => run.id === selected)?.sourceDatabaseId ??
                  'see selected enrichment report'}{' '}
                · Connection:{' '}
                {runs.find((run) => run.id === selected)?.connectionId ??
                  'see report'}{' '}
                · Destination database: {db.id} · Actor: {userId}.
              </p>
            )}
            <label className="block">
              <input
                type="checkbox"
                checked={approved}
                disabled={!admin}
                onChange={(e) => setApproved(e.target.checked)}
              />{' '}
              As Workspace administrator, I approve this self/company-managed
              read-only connection and the selected enrichment's source and
              destination databases for continuous field sync as my user. This
              includes the mapped record properties and referenced People email
              lookup. No Notion content writes are made.
            </label>
            {!admin && (
              <p>A Workspace administrator must approve this sync target.</p>
            )}
            <Button
              disabled={busy || !selected || !approved || !admin}
              onClick={() =>
                void act({
                  type: 'notion.migration',
                  userId,
                  action: 'sync.link',
                  runId: selected,
                  confirmSourceDelegation: true,
                })
              }
            >
              Save read-only baseline
            </Button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
    );
  return (
    <section className="space-y-2 border-b p-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span>
          Notion field sync · {target.dryRun ? 'preview · ' : ''}
          {target.status ?? 'not started'}
        </span>
        <Button
          size="sm"
          disabled={
            busy ||
            target.grantRevoked ||
            target.actorId !== userId ||
            (target.dryRun &&
              ['queued', 'running'].includes(target.status ?? ''))
          }
          onClick={() =>
            void act({
              type: 'notion.migration',
              userId,
              action: 'sync.run',
              databaseId: db.id,
              dryRun: false,
            })
          }
        >
          {target.baselineComplete ? 'Sync now' : 'Resume read-only baseline'}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={
            busy ||
            target.grantRevoked ||
            target.actorId !== userId ||
            !target.baselineComplete ||
            ['queued', 'running'].includes(target.status ?? '')
          }
          onClick={() =>
            void act({
              type: 'notion.migration',
              userId,
              action: 'sync.run',
              databaseId: db.id,
              dryRun: true,
            })
          }
        >
          Preview changes only
        </Button>
        <label>
          Automatic sync
          <select
            aria-label="Automatic Notion sync"
            value={target.policy}
            disabled={busy || !target.baselineComplete || target.grantRevoked}
            onChange={(e) =>
              void act({
                type: 'notion.migration',
                userId,
                action: 'sync.policy',
                databaseId: db.id,
                policy: e.target.value as 'on' | 'off' | 'inherit',
              })
            }
          >
            <option value="off">Off</option>
            <option value="inherit" disabled={target.actorId !== userId}>
              Follow Workspace
            </option>
            <option value="on" disabled={target.actorId !== userId}>
              On
            </option>
          </select>
        </label>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setExpanded(!expanded)}
        >
          Details
        </Button>
      </div>
      {!workspaceEnabled && (
        <p>Workspace automatic sync is paused. Manual sync is available.</p>
      )}
      {expanded && (
        <div className="space-y-2">
          <a
            href={'https://www.notion.so/' + target.sourceDatabaseId}
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            Open Notion source
          </a>
          <p>
            Existing row fields only. Local edits are held as conflicts. Body,
            attachment, new row/page, view and hierarchy sync are not included.
          </p>
          <p>
            Approved actor: {target.actorId}. Approved {target.approvedAt}.{' '}
            {target.grantRevoked
              ? 'Approval revoked. Remove and set up again for a new approval.'
              : 'Approval is limited to this source, destination and actor. Replacing the connection token requires a new approval.'}
          </p>
          <p>
            Managed columns:{' '}
            {target.managedFields.map((f) => f.name).join(', ')}
          </p>
          <p>
            Last complete source window: {target.cursor ?? 'not yet complete'}.
            Run: {target.activeRunId ?? 'none'}
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void act({
                type: 'notion.migration',
                userId,
                action: 'sync.storage',
                databaseId: db.id,
              })
            }
          >
            Inspect baseline storage
          </Button>
          {storage && (
            <p>
              {storage.rows} row bindings · {(storage.bytes / 1024).toFixed(1)}{' '}
              KiB of entry data (excluding database indexes).
            </p>
          )}
          {target.activeRunId && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void act({
                  type: 'notion.migration',
                  userId,
                  action: 'report',
                  runId: target.activeRunId!,
                })
              }
            >
              Download difference report
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  'Delete this sync correspondence and its baselines? Imported database content and saved reports remain.'
                )
              )
                void act({
                  type: 'notion.migration',
                  userId,
                  action: 'sync.unlink',
                  databaseId: db.id,
                });
            }}
          >
            Remove sync setup…
          </Button>
          {admin && !target.grantRevoked && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    'Revoke this target’s source approval and stop both manual and automatic sync?'
                  )
                )
                  void act({
                    type: 'notion.migration',
                    userId,
                    action: 'sync.revoke',
                    databaseId: db.id,
                  });
              }}
            >
              Revoke source approval…
            </Button>
          )}
        </div>
      )}
      {target.error && <p role="status">{target.error}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
};
