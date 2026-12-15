import { useEffect, useState } from 'react';

import type {
  NotionMigrationInput,
  NotionMigrationOutput,
} from '@colanode/client/mutations';
import type { LocalDatabaseNode } from '@colanode/client/types';
import type {
  NotionConnection,
  MigrationRun,
  MigrationEntry,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const NotionEnrichmentDialog = ({
  database,
  onClose,
}: {
  database: LocalDatabaseNode;
  onClose: () => void;
}) => {
  const { userId, workspaceId } = useWorkspace();
  const [connections, setConnections] = useState<NotionConnection[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [source, setSource] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [sources, setSources] = useState<{ id: string; name: string }[]>([]);
  const [properties, setProperties] = useState<
    { id: string; name: string; type: string }[]
  >([]);
  const [matches, setMatches] = useState<Record<string, string>>({});
  const [approximateViews, setApproximateViews] = useState<string[]>([]);
  const [runs, setRuns] = useState<MigrationRun[]>([]);
  const [runsCursor, setRunsCursor] = useState<string | null>(null);
  const [run, setRun] = useState<MigrationRun | null>(null);
  const [entries, setEntries] = useState<MigrationEntry[]>([]);
  const [counts, setCounts] = useState<
    NonNullable<NotionMigrationOutput['counts']>
  >([]);
  const [kind, setKind] = useState<
    'operation' | 'binding' | 'difference' | 'zip-binding'
  >('binding');
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const approximateCandidates = [
    ...new Map(
      entries.flatMap((entry) => {
        const source = entry.data.source as { id?: string } | undefined;
        return entry.kind === 'difference' &&
          typeof entry.data.view === 'string' &&
          source?.id
          ? [[source.id, entry.data.view] as const]
          : [];
      })
    ).entries(),
  ];
  const call = async (input: NotionMigrationInput) => {
    const result = await window.colanode.executeMutation(input);
    if (!result.success) throw new Error(result.error.message);
    return result.output;
  };
  const list = async (after?: string) => {
    const result = await call({
      type: 'notion.migration',
      userId,
      action: 'runs',
      databaseId: database.id,
      after,
    });
    setRuns(result.runs ?? []);
    setRunsCursor(result.nextCursor ?? null);
  };
  const inspect = async (id: string, selected = kind, after?: string) => {
    const result = await call({
      type: 'notion.migration',
      userId,
      action: 'run',
      runId: id,
      kind: selected,
      after,
    });
    setRun(result.run ?? null);
    setEntries(result.entries ?? []);
    setCounts(result.counts ?? []);
    setCursor(result.nextCursor ?? null);
  };
  useEffect(() => {
    void Promise.all([
      call({ type: 'notion.migration', userId, action: 'connections' }).then(
        (result) => setConnections(result.connections ?? [])
      ),
      list(),
    ]).catch(() =>
      setError('Could not load migrations. Check the server connection.')
    );
  }, [database.id, userId]);
  const active = run?.status === 'running' || run?.status === 'queued';
  useEffect(() => {
    if (!active || !run) return;
    const timer = setInterval(() => {
      void inspect(run.id).catch(() =>
        setError(
          'Progress could not be refreshed. The server run may still be active.'
        )
      );
    }, 3000);
    return () => clearInterval(timer);
  }, [active, run?.id, kind]);
  const act = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Migration operation failed.'
      );
    } finally {
      setBusy(false);
    }
  };
  const loadSource = async (value = source) => {
    const result = await call({
      type: 'notion.migration',
      userId,
      action: 'source',
      databaseId: database.id,
      connectionId,
      source: value,
    });
    setSourceId(result.dataSourceId ?? '');
    setProperties(result.properties ?? []);
    setMatches({});
    setApproximateViews([]);
    if (result.sources?.length) setSources(result.sources);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Supplement from Notion</DialogTitle>
          <DialogDescription>
            Preview matches for this database, add People and select/status
            columns, and restore supported table/board views. Existing columns,
            bodies and attachments are kept. Runs continue on the server when
            this dialog is closed.
          </DialogDescription>
        </DialogHeader>
        <label>
          Notion connection
          <select
            aria-label="Notion connection"
            className="block w-full border rounded p-2"
            value={connectionId}
            disabled={busy}
            onChange={(event) => {
              setConnectionId(event.target.value);
              setSourceId('');
              setProperties([]);
              setSources([]);
              setMatches({});
            }}
          >
            <option value="">Choose a connection</option>
            {connections
              .filter((connection) => connection.enabled)
              .map((connection) => (
                <option key={connection.id} value={connection.id}>
                  {connection.name}
                </option>
              ))}
          </select>
        </label>
        {!connections.some((connection) => connection.enabled) && (
          <p>
            Ask a Workspace administrator to register a read-only Notion
            connection in Workspace settings.
          </p>
        )}
        <label>
          Source Notion database URL
          <Input
            value={source}
            disabled={busy}
            onChange={(event) => {
              setSource(event.target.value);
              setSourceId('');
              setMatches({});
              setProperties([]);
            }}
          />
        </label>
        <Button
          disabled={busy || !connectionId || !source.trim()}
          onClick={() => void act(() => loadSource())}
        >
          Read source columns
        </Button>
        {sources.length > 1 && (
          <label>
            Source data collection
            <select
              className="block w-full border rounded p-2"
              value={sourceId}
              onChange={(event) =>
                void act(() => loadSource(event.target.value))
              }
            >
              {sources.map((item) => (
                <option key={item.id} value={item.id.replaceAll('-', '')}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {!!properties.length && (
          <fieldset className="space-y-2">
            <legend>Match existing rows by these columns</legend>
            <p className="text-sm">
              Choose a unique business key or a combination of columns. Both
              sides must match exactly and uniquely. Missing and ambiguous rows
              will be reported.
            </p>
            {[
              { id: 'name', name: database.nameField?.name || 'Name' },
              ...Object.values(database.fields).filter((field) =>
                [
                  'text',
                  'number',
                  'select',
                  'boolean',
                  'date',
                  'url',
                  'email',
                  'phone',
                ].includes(field.type)
              ),
            ].map((field) => (
              <label key={field.id} className="flex items-center gap-2">
                <span>{field.name}</span>
                <select
                  aria-label={`Match ${field.name}`}
                  className="border rounded p-1"
                  value={matches[field.id] ?? ''}
                  onChange={(event) =>
                    setMatches((current) => ({
                      ...current,
                      [field.id]: event.target.value,
                    }))
                  }
                >
                  <option value="">Do not use for matching</option>
                  {properties
                    .filter((property) =>
                      [
                        'title',
                        'rich_text',
                        'select',
                        'status',
                        'number',
                        'checkbox',
                        'date',
                        'url',
                        'email',
                        'phone_number',
                      ].includes(property.type)
                    )
                    .map((property) => (
                      <option key={property.id} value={property.id}>
                        {property.name} ({property.type})
                      </option>
                    ))}
                </select>
              </label>
            ))}
          </fieldset>
        )}
        <Button
          disabled={busy || !sourceId || !Object.values(matches).some(Boolean)}
          onClick={() =>
            void act(async () => {
              const result = await call({
                type: 'notion.migration',
                userId,
                action: 'preview',
                input: {
                  databaseId: database.id,
                  connectionId,
                  dataSourceId: sourceId,
                  approximateViews,
                  matchFields: Object.fromEntries(
                    Object.entries(matches).filter(([, value]) => value)
                  ),
                },
              });
              if (result.run) {
                setKind('binding');
                await inspect(result.run.id, 'binding');
              }
              await list();
            })
          }
        >
          Create preview (no database writes)
        </Button>
        <section className="border-t pt-3 space-y-2">
          <h3 className="font-semibold">Saved migration records</h3>
          <p className="text-sm">
            Retained without expiry. Inspect each record before deleting it.
            Deletion removes matching and resume information; imported database
            content remains.
          </p>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void act(() => list())}
          >
            Refresh records
          </Button>
          {runs.map((item) => (
            <Button
              key={item.id}
              variant="outline"
              onClick={() =>
                void act(async () => {
                  setConfirmDelete(false);
                  await inspect(item.id);
                })
              }
            >
              {item.createdAt} · {item.kind} · {item.status}
            </Button>
          ))}
          {runsCursor && (
            <Button
              variant="outline"
              onClick={() => void act(() => list(runsCursor))}
            >
              Next records
            </Button>
          )}
        </section>
        {run && (
          <section className="space-y-2 border-t pt-3">
            <p role="status">
              {run.status} · {run.phase} · {run.entries} saved entries ·{' '}
              {(run.bytes / 1024).toFixed(1)} KiB of entry data
            </p>
            {run.error && <p role="alert">{run.error}</p>}
            {run.connectionId && (
              <p className="text-sm">
                Saved run connection:{' '}
                {connections.find(
                  (connection) => connection.id === run.connectionId
                )?.name ?? 'Deleted connection'}
                {run.sourceDatabaseId && (
                  <>
                    {' '}
                    ·{' '}
                    <a
                      className="underline"
                      href={`https://www.notion.so/${run.sourceDatabaseId}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open source database
                    </a>
                  </>
                )}
              </p>
            )}
            <p className="text-sm">
              {counts
                .map((count) => `${count.kind}: ${count.count} ${count.state}`)
                .join(' · ')}
            </p>
            <div className="flex gap-2 flex-wrap">
              {(
                ['binding', 'operation', 'difference', 'zip-binding'] as const
              ).map((value) => (
                <Button
                  variant="outline"
                  key={value}
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      setKind(value);
                      await inspect(run.id, value);
                    })
                  }
                >
                  {value === 'binding'
                    ? 'Matched rows'
                    : value === 'operation'
                      ? 'Planned changes'
                      : value === 'difference'
                        ? 'Differences'
                        : 'ZIP ID mappings'}
                </Button>
              ))}
            </div>
            <ul className="space-y-1 text-sm">
              {entries.map((entry) => (
                <li key={entry.key}>
                  {entry.kind === 'difference' ? (
                    <span>
                      {String(entry.data.code)}{' '}
                      {String(entry.data.setting ?? '')}
                    </span>
                  ) : entry.kind === 'binding' ? (
                    <span>Matched {String(entry.data.matchKey ?? '')}</span>
                  ) : entry.kind === 'zip-binding' ? (
                    <span>{String(entry.data.sourcePath)}</span>
                  ) : entry.data.action === 'field' ? (
                    <span>
                      Add column{' '}
                      {String((entry.data.field as { name: string }).name)}
                    </span>
                  ) : entry.data.action === 'view' ? (
                    <span>
                      Add view{' '}
                      {String((entry.data.attributes as { name: string }).name)}
                    </span>
                  ) : (
                    <span>
                      Set {String(entry.data.fieldName ?? 'supplemental value')}{' '}
                      · {String(entry.data.displayValue ?? '')}
                      {' · '}
                      {String(entry.data.matchKey ?? 'matched record')}
                    </span>
                  )}
                  {' · '}
                  {entry.state}
                  {entry.sourceId && /^[a-f0-9]{32}$/i.test(entry.sourceId) && (
                    <a
                      className="underline ml-2"
                      href={
                        run.sourceDatabaseId &&
                        (entry.data.view || entry.data.action === 'view')
                          ? `https://www.notion.so/${run.sourceDatabaseId}?v=${entry.sourceId}`
                          : `https://www.notion.so/${entry.sourceId}`
                      }
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open source
                    </a>
                  )}
                  {entry.destinationId &&
                    (entry.kind !== 'operation' ||
                      entry.data.action === 'record') && (
                      <a
                        className="underline ml-2"
                        href={`/${workspaceId}/${entry.destinationId}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open destination
                      </a>
                    )}
                </li>
              ))}
            </ul>
            {!!approximateCandidates.length && (
              <fieldset className="space-y-1 text-sm">
                <legend>Optional approximate views for a new preview</legend>
                <p>
                  Selected views may omit unsupported filters, sorts or
                  grouping. Review the differences above, then create a new
                  preview to include them. Unsupported view types remain
                  skipped.
                </p>
                {approximateCandidates.map(([id, name]) => (
                  <label className="flex gap-2" key={id}>
                    <input
                      type="checkbox"
                      checked={approximateViews.includes(id)}
                      onChange={(event) =>
                        setApproximateViews((selected) =>
                          event.target.checked
                            ? [...selected, id]
                            : selected.filter((value) => value !== id)
                        )
                      }
                    />
                    Include an approximate copy of {name} in the next preview
                  </label>
                ))}
              </fieldset>
            )}
            {cursor && (
              <Button
                variant="outline"
                onClick={() => void act(() => inspect(run.id, kind, cursor))}
              >
                Next entries
              </Button>
            )}
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void act(() => inspect(run.id))}
            >
              Refresh run
            </Button>
            {active && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await call({
                      type: 'notion.migration',
                      userId,
                      action: 'pause',
                      runId: run.id,
                    });
                    await inspect(run.id);
                  })
                }
              >
                Pause after current operation
              </Button>
            )}
            {run.status === 'paused' && !run.planHash && (
              <Button
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await call({
                      type: 'notion.migration',
                      userId,
                      action: 'resume',
                      runId: run.id,
                    });
                    await inspect(run.id);
                  })
                }
              >
                Resume preview
              </Button>
            )}
            {run.planHash &&
              ['ready', 'paused', 'completed'].includes(run.status) && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await call({
                        type: 'notion.migration',
                        userId,
                        action: 'apply',
                        runId: run.id,
                        planHash: run.planHash!,
                      });
                      await inspect(run.id);
                    })
                  }
                >
                  {run.status === 'ready'
                    ? 'Apply reviewed changes'
                    : 'Resume / recheck saved changes'}
                </Button>
              )}
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const result = await call({
                    type: 'notion.migration',
                    userId,
                    action: 'report',
                    runId: run.id,
                  });
                  const url = result.reportUrl;
                  if (!url) throw new Error('Report unavailable.');
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = 'migration-report.enrich.json';
                  link.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                })
              }
            >
              Download difference report
            </Button>
            <Button
              variant="outline"
              disabled={busy || active}
              onClick={() => setConfirmDelete(true)}
            >
              Delete saved record…
            </Button>
            {confirmDelete && (
              <div className="border p-3">
                <p>
                  Delete {run.entries} entries ({(run.bytes / 1024).toFixed(1)}{' '}
                  KiB) for this run? Matching and resume information will be
                  lost. Database content and the Notion connection remain.
                </p>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await call({
                        type: 'notion.migration',
                        userId,
                        action: 'delete',
                        runId: run.id,
                      });
                      setRun(null);
                      setConfirmDelete(false);
                      await list();
                    })
                  }
                >
                  Confirm record deletion
                </Button>
                <Button
                  variant="outline"
                  onClick={() => setConfirmDelete(false)}
                >
                  Keep record
                </Button>
              </div>
            )}
          </section>
        )}
        {error && <p role="alert">{error}</p>}
      </DialogContent>
    </Dialog>
  );
};
