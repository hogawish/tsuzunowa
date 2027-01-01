import { eq, useLiveQuery } from '@tanstack/react-db';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { WorkspaceBrowseQueryInput } from '@colanode/client/queries';
import { IdType, isIdOfType } from '@colanode/core';
import { collections } from '@colanode/ui/collections';
import { BodySearchDialog } from '@colanode/ui/components/documents/body-search-dialog';
import { SourceSearchDialog } from '@colanode/ui/components/documents/source-search-dialog';
import { SharedPageDocument } from '@colanode/ui/components/pages/shared-page-document';
import { DeletedNotice } from '@colanode/ui/components/trash/deleted-notice';
import { Button } from '@colanode/ui/components/ui/button';
import { Link } from '@colanode/ui/components/ui/link';
import { WorkspaceSyncStatus } from '@colanode/ui/components/workspaces/workspace-sync-status';
import {
  ActivePageSync,
  usePublishPageSync,
} from '@colanode/ui/contexts/active-page-sync';
import { useApp } from '@colanode/ui/contexts/app';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';

const useBrowseRead = (input: WorkspaceBrowseQueryInput) => {
  const online = useOnline();
  const { workspaceId, accountId } = useWorkspace();
  const serverChatEnabled = useServer().attributes?.chatEnabled;
  const query = useQuery(
    { ...input, offline: !online, serverChatEnabled },
    { gcTime: 0, retry: false, refetchOnWindowFocus: true }
  );
  const refetch = query.refetch;
  useEffect(() => {
    const reconnect = () => void refetch();
    const subscription = window.eventBus.subscribe((event) => {
      if (
        (event.type === 'workspace.updated' ||
          event.type === 'workspace.deleted') &&
        event.workspace.userId === input.userId
      )
        reconnect();
      if (
        event.type === 'account.connection.message.received' &&
        event.accountId === accountId &&
        event.message.type === 'workspace.updated' &&
        event.message.workspaceId === workspaceId
      )
        reconnect();
      if (
        event.type === 'account.connection.opened' &&
        event.accountId === accountId
      )
        reconnect();
    });
    return () => {
      window.eventBus.unsubscribe(subscription);
    };
  }, [input.userId, accountId, workspaceId, refetch]);
  return query;
};

const useOnline = () => {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    update();
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
};

export const WorkspaceBrowseHeader = () => {
  const { accountId, userId } = useWorkspace();
  const isWeb = useApp().type === 'web';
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
      className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2"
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
      <SourceSearchDialog />
      <Link
        to="/workspace/$userId/settings"
        params={{ userId }}
        className="ml-auto text-sm underline"
      >
        Settings
      </Link>
      {isWeb && <WorkspaceSyncStatus />}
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
  const query = useBrowseRead({
    type: 'workspace.browse',
    operation: 'node',
    userId,
    nodeId,
  });
  useEffect(() => {
    if (isIdOfType(nodeId, IdType.Page)) {
      window.colanode?.recordNodeVisit?.({ userId, pageId: nodeId });
    }
  }, [nodeId, userId]);
  const isDocument =
    isIdOfType(nodeId, IdType.Page) || isIdOfType(nodeId, IdType.Record);
  const nodeBody =
    isDocument && (query.isFetching || query.data?.kind !== 'node')
      ? getBrowseBodyStatus(query, online)
      : undefined;
  usePublishBrowseStatus(nodeId, nodeBody, query.refetch);
  return (
    <main className="mx-auto max-w-3xl space-y-5 px-6 py-8">
      {query.isFetching ? (
        <p role="status">Opening item…</p>
      ) : query.data?.kind === 'node' ? (
        <>
          <h1 className="text-2xl font-semibold">
            {query.data.node.name ?? 'Untitled'}
          </h1>
          {(query.data.node.kind === 'page' ||
            query.data.node.kind === 'record') && (
            <BrowseDocument
              nodeId={nodeId}
              title={query.data.node.name ?? 'Untitled'}
            />
          )}
          {query.data.node.kind !== 'record' && (
            <BrowseList
              parentId={nodeId}
              label={
                query.data.node.kind === 'database' ? 'Records' : 'Contents'
              }
            />
          )}
        </>
      ) : !online ? (
        <p role="status">This item is unavailable offline.</p>
      ) : (
        <DeletedNotice
          key={nodeId}
          nodeId={nodeId}
          onRestore={() => void query.refetch()}
        >
          <BrowseUnavailable
            denied={query.data?.kind === 'denied'}
            retry={query.refetch}
          />
        </DeletedNotice>
      )}
    </main>
  );
};

const BrowseDocument = ({
  nodeId,
  title,
}: {
  nodeId: string;
  title: string;
}) => {
  const { userId } = useWorkspace();
  const online = useOnline();
  const managedServer = useServer().attributes?.chatEnabled !== undefined;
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
  usePublishBrowseStatus(
    nodeId,
    getBrowseBodyStatus(query, online),
    query.refetch
  );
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
  const canPin = query.data.body.offlineAllowed ?? !managedServer;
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
      {canPin ? (
        <Button
          variant="outline"
          size="sm"
          disabled={savingPin}
          onClick={() => void changePin()}
        >
          {pinned ? 'Unpin offline copy' : 'Keep offline'}
        </Button>
      ) : (
        <p role="status">Available while connected.</p>
      )}
      {!online && <p role="status">Showing the last saved offline copy.</p>}
      {pinError && <p role="status">{pinError}</p>}
      <SharedPageDocument pageId={nodeId} content={query.data.body.content} />
    </>
  );
};

const getBrowseBodyStatus = (
  query: ReturnType<typeof useBrowseRead>,
  online: boolean
): ActivePageSync['body'] => {
  if (query.isFetching) return 'loading';
  if (query.data?.kind === 'denied') return 'denied';
  if (query.data?.kind !== 'body') return online ? 'failed' : 'unavailable';
  if (!online) return 'local';
  const { content, revision } = query.data.body;
  return content === null && revision === null ? 'empty' : 'ready';
};

const usePublishBrowseStatus = (
  pageId: string,
  body: ActivePageSync['body'] | undefined,
  refetch: ReturnType<typeof useBrowseRead>['refetch']
) => {
  const publish = usePublishPageSync();
  useEffect(() => {
    if (!publish || !body) return;
    publish({
      pageId,
      body,
      edits: 'unknown',
      retry:
        body === 'failed' || body === 'unavailable' || body === 'loading'
          ? () => void refetch()
          : undefined,
    });
    return () => publish(null);
  }, [publish, pageId, body, refetch]);
};
