import { useEffect, useState } from 'react';

import type { NotionMigrationInput } from '@colanode/client/mutations';
import type {
  NotionConnection,
  MigrationRun,
  MigrationEntry,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const WorkspaceNotionConnections = () => {
  const { userId } = useWorkspace();
  const [connections, setConnections] = useState<NotionConnection[]>([]);
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [configured, setConfigured] = useState(true);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [rotating, setRotating] = useState<string | null>(null);
  const [runs, setRuns] = useState<MigrationRun[]>([]);
  const [runCursor, setRunCursor] = useState<string | null>(null);
  const [inspected, setInspected] = useState<MigrationRun | null>(null);
  const [entries, setEntries] = useState<MigrationEntry[]>([]);
  const [entryCursor, setEntryCursor] = useState<string | null>(null);
  const [deleteRun, setDeleteRun] = useState(false);
  const listRuns = async (after?: string) => {
    const result = await window.colanode.executeMutation({
      type: 'notion.migration',
      userId,
      action: 'runs',
      after,
    });
    if (!result.success) throw new Error(result.error.message);
    setRuns(result.output.runs ?? []);
    setRunCursor(result.output.nextCursor ?? null);
  };
  const inspect = async (run: MigrationRun, after?: string) => {
    const result = await window.colanode.executeMutation({
      type: 'notion.migration',
      userId,
      action: 'run',
      runId: run.id,
      kind: run.kind === 'zip' ? 'zip-binding' : 'difference',
      after,
    });
    if (!result.success) throw new Error(result.error.message);
    setInspected(result.output.run ?? null);
    setEntries(result.output.entries ?? []);
    setEntryCursor(result.output.nextCursor ?? null);
  };
  const refresh = async () => {
    const result = await window.colanode.executeMutation({
      type: 'notion.migration',
      userId,
      action: 'connections',
    });
    if (!result.success) throw new Error(result.error.message);
    setConnections(result.output.connections ?? []);
    setConfigured(result.output.configured ?? false);
  };
  useEffect(() => {
    void Promise.all([refresh(), listRuns()]).catch(() =>
      setError('Could not load Notion connections or migration records.')
    );
  }, [userId]);
  const act = async (input: NotionMigrationInput) => {
    setBusy(true);
    setError('');
    try {
      const result = await window.colanode.executeMutation(input);
      if (!result.success) throw new Error(result.error.message);
      setName('');
      setDeleting(null);
      setRotating(null);
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Connection operation failed.'
      );
    } finally {
      setToken('');
      setBusy(false);
    }
  };
  return (
    <section className="space-y-3 border-t pt-4">
      <h2 className="text-lg font-semibold">Notion connections</h2>
      <p className="text-sm">
        Register a read-only internal connection shared with the source
        databases. Database editors in this Workspace can select it for
        migration. People matching needs user information with email addresses.
      </p>
      {!configured && (
        <p role="status">
          The server administrator must configure notionMigration.encryptionKey
          before registering a connection.
        </p>
      )}
      <label className="block">
        Connection name
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy}
        />
      </label>
      <label className="block">
        {rotating
          ? 'Replacement Notion token'
          : 'Notion internal connection token'}
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(event) => setToken(event.target.value)}
          disabled={busy}
        />
      </label>
      <Button
        disabled={
          busy || !configured || !token.trim() || (!rotating && !name.trim())
        }
        onClick={() =>
          void act(
            rotating
              ? {
                  type: 'notion.migration',
                  userId,
                  action: 'connection.update',
                  connectionId: rotating,
                  token,
                }
              : {
                  type: 'notion.migration',
                  userId,
                  action: 'connection.create',
                  name,
                  token,
                }
          )
        }
      >
        {rotating
          ? 'Replace token and test connection'
          : 'Test and register connection'}
      </Button>
      {rotating && (
        <Button
          variant="outline"
          onClick={() => {
            setRotating(null);
            setToken('');
          }}
        >
          Cancel replacement
        </Button>
      )}
      <ul className="space-y-2">
        {connections.map((connection) => (
          <li key={connection.id} className="space-x-2 text-sm">
            <span>
              {connection.name} · {connection.enabled ? 'Enabled' : 'Stopped'}
              {connection.credentialsUnavailable &&
                ' · Saved token unavailable; stopping and deletion remain available'}
              {connection.restricted
                ? ' · Provider blocked; explicit revalidation required'
                : connection.identityVerified
                  ? ' · Source identity verified'
                  : ' · Identity revalidation required for continuous sync'}
              {connection.retryAt &&
                Date.parse(connection.retryAt) > Date.now() &&
                ` · Shared read wait until ${connection.retryAt}`}
            </span>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void act({
                  type: 'notion.migration',
                  userId,
                  action: 'connection.update',
                  connectionId: connection.id,
                  enabled: !connection.enabled,
                })
              }
            >
              {connection.enabled ? 'Stop' : 'Enable'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    'Explicitly recheck this connection with Notion and clear its saved provider restriction only if the same identity is readable? Enable alone does not clear restrictions.'
                  )
                )
                  void act({
                    type: 'notion.migration',
                    userId,
                    action: 'connection.revalidate',
                    connectionId: connection.id,
                  });
              }}
            >
              Revalidate access…
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setRotating(connection.id);
                setToken('');
              }}
            >
              Replace token
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setDeleting(connection.id)}
            >
              Delete
            </Button>
            {deleting === connection.id && (
              <div>
                <p>
                  Delete this saved connection? Runs using it will stop. Create
                  a new preview with another connection to continue. Imported
                  data and migration records remain.
                </p>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() =>
                    void act({
                      type: 'notion.migration',
                      userId,
                      action: 'connection.delete',
                      connectionId: connection.id,
                    })
                  }
                >
                  Confirm deletion
                </Button>
                <Button variant="outline" onClick={() => setDeleting(null)}>
                  Cancel
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <h3 className="font-semibold">Migration storage</h3>
      <p className="text-sm">
        Records have no expiry. Inspect saved contents and entry-data size
        before explicit deletion. Administrators can also remove records whose
        destination database was deleted.
      </p>
      <Button
        variant="outline"
        disabled={busy}
        onClick={() =>
          void listRuns().catch(() => setError('Could not load records.'))
        }
      >
        Refresh migration records
      </Button>
      {runs.map((run) => (
        <div key={run.id} className="text-sm">
          <Button
            variant="outline"
            onClick={() => {
              setDeleteRun(false);
              void inspect(run).catch(() =>
                setError('Could not inspect the record.')
              );
            }}
          >
            {run.createdAt} · {run.kind} · {run.status} ·{' '}
            {(run.bytes / 1024).toFixed(1)} KiB
          </Button>
        </div>
      ))}
      {runCursor && (
        <Button
          variant="outline"
          onClick={() =>
            void listRuns(runCursor).catch(() =>
              setError('Could not load records.')
            )
          }
        >
          Next records
        </Button>
      )}
      {inspected && (
        <div className="border rounded p-3 space-y-2 text-sm">
          <p>
            Database: {inspected.databaseId} · {inspected.entries} entries ·{' '}
            {(inspected.bytes / 1024).toFixed(1)} KiB of entry data ·{' '}
            {inspected.status}
          </p>
          <ul>
            {entries.map((entry) => (
              <li key={entry.key}>
                {String(entry.data.sourcePath ?? entry.data.code ?? entry.kind)}{' '}
                · {entry.state}
              </li>
            ))}
          </ul>
          {entryCursor && (
            <Button
              variant="outline"
              onClick={() =>
                void inspect(inspected, entryCursor).catch(() =>
                  setError('Could not load entries.')
                )
              }
            >
              Next entries
            </Button>
          )}
          {['running', 'queued'].includes(inspected.status) ? (
            <Button
              variant="outline"
              onClick={() =>
                void act({
                  type: 'notion.migration',
                  userId,
                  action: 'pause',
                  runId: inspected.id,
                }).then(() => inspect(inspected))
              }
            >
              Pause before deleting
            </Button>
          ) : (
            <Button variant="outline" onClick={() => setDeleteRun(true)}>
              Delete saved migration record…
            </Button>
          )}
          {deleteRun && (
            <div>
              <p>
                Delete {inspected.entries} saved entries (
                {(inspected.bytes / 1024).toFixed(1)} KiB)? Resume and matching
                information will be removed. Imported content and the connection
                remain.
              </p>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={async () => {
                  await act({
                    type: 'notion.migration',
                    userId,
                    action: 'delete',
                    runId: inspected.id,
                  });
                  setInspected(null);
                  setDeleteRun(false);
                  await listRuns();
                }}
              >
                Confirm migration record deletion
              </Button>
              <Button variant="outline" onClick={() => setDeleteRun(false)}>
                Keep record
              </Button>
            </div>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
};
