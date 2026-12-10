import { eq, useLiveQuery } from '@tanstack/react-db';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import type { BrowseBody } from '@colanode/client/queries';
import { collections } from '@colanode/ui/collections';
import { BodySearchDialog } from '@colanode/ui/components/documents/body-search-dialog';
import { SharedPageDocument } from '@colanode/ui/components/pages/shared-page-document';
import { Button } from '@colanode/ui/components/ui/button';
import { Link } from '@colanode/ui/components/ui/link';
import { WorkspaceBrowseCreateChild } from '@colanode/ui/components/workspaces/workspace-browse-create-child';
import { WorkspaceBrowseDatabase } from '@colanode/ui/components/workspaces/workspace-browse-database';
import { WorkspaceBrowseEditor } from '@colanode/ui/components/workspaces/workspace-browse-editor';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  useBrowseRead,
  useOnline,
} from '@colanode/ui/hooks/use-workspace-browse-read';

export const WorkspaceBrowseHeader = () => {
  const { accountId, userId } = useWorkspace();
  const navigate = useNavigate();
  const workspaces = useLiveQuery(
    (q) =>
      q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) => eq(workspaces.accountId, accountId)),
    [accountId]
  ).data;

  return (
    <nav
      className="flex min-h-12 items-center gap-3 border-b px-4"
      aria-label="Workspace navigation"
    >
      <select
        aria-label="Workspace"
        className="max-w-52 rounded-sm border bg-background p-1 text-sm"
        value={userId}
        onChange={(event) =>
          void navigate({
            to: '/workspace/$userId/home',
            params: { userId: event.target.value },
          })
        }
      >
        {workspaces.map((workspace) => (
          <option key={workspace.userId} value={workspace.userId}>
            {workspace.name}
          </option>
        ))}
      </select>
      <Link
        to="/workspace/$userId/home"
        params={{ userId }}
        className="text-sm underline"
      >
        Spaces
      </Link>
      <BodySearchDialog />
      <Link
        to="/workspace/$userId/settings"
        params={{ userId }}
        className="ml-auto text-sm underline"
      >
        Settings
      </Link>
    </nav>
  );
};

export const WorkspaceBrowseHome = () => {
  const { userId } = useWorkspace();
  const online = useOnline();
  return (
    <main className="mx-auto max-w-3xl space-y-4 px-6 py-8">
      <h1 className="text-2xl font-semibold">
        {online ? 'Spaces and shared pages' : 'Available offline'}
      </h1>
      <BrowseList
        key={userId}
        emptyMessage={
          online
            ? 'No spaces or shared pages.'
            : 'No recently opened documents are saved on this device.'
        }
      />
    </main>
  );
};

const BrowseList = ({
  parentId,
  label,
  emptyMessage,
}: {
  parentId?: string;
  label?: string;
  emptyMessage?: string;
}) => {
  const { userId } = useWorkspace();
  const [cursors, setCursors] = useState<Array<string | undefined>>([
    undefined,
  ]);
  const query = useBrowseRead({
    type: 'workspace.browse',
    operation: 'list',
    userId,
    parentId,
    cursor: cursors.at(-1),
  });
  if (query.isFetching) return <p role="status">Loading list…</p>;
  if (query.data?.kind !== 'list')
    return (
      <BrowseUnavailable
        denied={query.data?.kind === 'denied'}
        retry={query.refetch}
      />
    );
  const { items, nextCursor } = query.data.list;
  return (
    <section aria-label={label}>
      {label && items.length > 0 && (
        <h2 className="mb-2 text-lg font-medium">{label}</h2>
      )}
      {items.length === 0 && emptyMessage && <p>{emptyMessage}</p>}
      <ul className="divide-y">
        {items.map((node) => (
          <li key={node.id}>
            <Link
              to="/workspace/$userId/$nodeId"
              params={{ userId, nodeId: node.id }}
              className="flex justify-between gap-2 px-2 py-2 text-sm hover:bg-accent"
            >
              <span className="break-words">{node.name ?? 'Untitled'}</span>
              <span className="text-muted-foreground">{node.kind}</span>
            </Link>
          </li>
        ))}
      </ul>
      {(cursors.length > 1 || nextCursor) && (
        <div className="mt-3 flex gap-2">
          <Button
            variant="outline"
            disabled={cursors.length === 1}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            disabled={!nextCursor}
            onClick={() => setCursors([...cursors, nextCursor ?? undefined])}
          >
            Next
          </Button>
        </div>
      )}
    </section>
  );
};

const BrowseUnavailable = ({
  denied,
  retry,
}: {
  denied: boolean;
  retry: () => unknown;
}) => (
  <div className="flex items-center gap-2">
    <p role="status">
      {denied ? 'This item is unavailable.' : 'Could not read from the server.'}
    </p>
    {!denied && (
      <Button variant="outline" onClick={() => void retry()}>
        Try again
      </Button>
    )}
  </div>
);

export const WorkspaceBrowseNode = ({ nodeId }: { nodeId: string }) => {
  const { userId } = useWorkspace();
  const online = useOnline();
  const [edit, setEdit] = useState<{ userId: string; body: BrowseBody }>();
  const openEdit =
    edit?.userId === userId && edit.body.id === nodeId ? edit : null;
  const query = useBrowseRead({
    type: 'workspace.browse',
    operation: 'node',
    userId,
    nodeId,
  });
  const node =
    !query.isError && query.data?.kind === 'node' ? query.data.node : null;
  const [lastDatabase, setLastDatabase] = useState<{
    userId: string;
    nodeId: string;
  }>();
  const isDatabase = node?.kind === 'database';
  useEffect(() => {
    if (online && isDatabase) setLastDatabase({ userId, nodeId });
  }, [online, isDatabase, userId, nodeId]);
  const canEdit = online && !query.isFetching && node?.canEdit === true;
  return (
    <main className="mx-auto max-w-3xl space-y-5 px-6 py-8">
      {node && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="min-w-0 break-words text-2xl font-semibold">
            {node.name ?? 'Untitled'}
          </h1>
          {node.createChild && !openEdit && (
            <WorkspaceBrowseCreateChild
              key={`${userId}:${nodeId}:${node.createChild}`}
              userId={userId}
              parentId={nodeId}
              parentName={node.name ?? 'Untitled'}
              kind={node.createChild}
              available={online && !query.isFetching}
            />
          )}
        </div>
      )}
      {query.isFetching ? (
        <p role="status">Opening item…</p>
      ) : node ? (
        <>
          {!openEdit && (node.kind === 'page' || node.kind === 'record') && (
            <BrowseDocument
              nodeId={nodeId}
              title={node.name ?? 'Untitled'}
              onEdit={canEdit ? (body) => setEdit({ userId, body }) : undefined}
            />
          )}
          {node.kind === 'database' ? (
            <WorkspaceBrowseDatabase
              key={nodeId}
              databaseId={nodeId}
              records={<BrowseList parentId={nodeId} label="Records" />}
            />
          ) : !openEdit && node.kind !== 'record' ? (
            <BrowseList parentId={nodeId} label="Contents" />
          ) : null}
        </>
      ) : !online ? (
        <p role="status">
          {lastDatabase?.userId === userId && lastDatabase.nodeId === nodeId
            ? 'Database views and records are available online.'
            : 'This item is unavailable offline.'}
        </p>
      ) : (
        <BrowseUnavailable
          denied={query.data?.kind === 'denied'}
          retry={query.refetch}
        />
      )}
      {openEdit && (
        <WorkspaceBrowseEditor
          userId={userId}
          body={openEdit.body}
          paused={!canEdit}
          pauseMessage={
            !online
              ? 'Reconnect to continue editing.'
              : query.isFetching
                ? 'Checking editing access…'
                : 'Editing access is unavailable. Your unsaved changes are still open.'
          }
          onAccessChanged={() => void query.refetch()}
          onClose={() => {
            setEdit(undefined);
            void query.refetch();
          }}
        />
      )}
    </main>
  );
};

const BrowseDocument = ({
  nodeId,
  title,
  onEdit,
}: {
  nodeId: string;
  title: string;
  onEdit?: (body: BrowseBody) => void;
}) => {
  const { userId } = useWorkspace();
  const online = useOnline();
  const [pinOverride, setPinOverride] = useState<boolean>();
  const [pinError, setPinError] = useState<string>();
  const [savingPin, setSavingPin] = useState(false);
  const query = useBrowseRead({
    type: 'workspace.browse',
    operation: 'body',
    userId,
    nodeId,
    title,
  });
  useEffect(() => setPinOverride(undefined), [query.data]);
  if (query.isFetching) return <p role="status">Loading document…</p>;
  if (!online && query.data?.kind !== 'body') {
    return (
      <p role="status">This document has not been saved for offline use.</p>
    );
  }
  if (query.data?.kind !== 'body')
    return (
      <BrowseUnavailable
        denied={query.data?.kind === 'denied'}
        retry={query.refetch}
      />
    );
  const pinned = pinOverride ?? query.data.pinned;
  const body = query.data.body;
  const changePin = async () => {
    setSavingPin(true);
    setPinError(undefined);
    try {
      const result = await window.colanode.executeMutation({
        type: 'workspace.browse.pin',
        userId,
        nodeId,
        pinned: !pinned,
      });
      if (result.success) setPinOverride(result.output.pinned);
      else setPinError(result.error.message);
    } catch {
      setPinError('Could not update the offline copy.');
    } finally {
      setSavingPin(false);
    }
  };
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={savingPin}
        onClick={() => void changePin()}
      >
        {pinned ? 'Unpin offline copy' : 'Keep offline'}
      </Button>
      {online && onEdit && body.mode === 'crdt' && (
        <Button variant="outline" size="sm" onClick={() => onEdit(body)}>
          Edit document
        </Button>
      )}
      {!online && <p role="status">Showing the last saved offline copy.</p>}
      {pinError && <p role="status">{pinError}</p>}
      <SharedPageDocument pageId={nodeId} content={body.content} />
    </>
  );
};
