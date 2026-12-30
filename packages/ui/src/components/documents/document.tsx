import { FocusPosition } from '@tiptap/core';
import { useCallback, useEffect, useRef, useState } from 'react';

import { isNodeSynced } from '@colanode/client/lib';
import type { DocumentPresence } from '@colanode/client/queries';
import { LocalNode } from '@colanode/client/types';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import {
  SyncIndicator,
  SyncIndicatorState,
} from '@colanode/ui/components/ui/sync-indicator';
import {
  usePublishPageSync,
  type ActivePageSync,
} from '@colanode/ui/contexts/active-page-sync';
import { useApp } from '@colanode/ui/contexts/app';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDocumentSync } from '@colanode/ui/hooks/use-document-sync';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';
import { useServerConnection } from '@colanode/ui/hooks/use-server-connection';
import { useBodyNotSaved } from '@colanode/ui/lib/body-saves';

interface DocumentProps {
  node: LocalNode;
  canEdit: boolean;
  /** Held back by a lock, not by what this person may do. */
  locked?: boolean;
  autoFocus?: FocusPosition;
}

export const Document = (props: DocumentProps) => {
  const { userId } = useWorkspace();
  const Content =
    useApp().type === 'web' && props.node.type === 'page'
      ? WebPage
      : OpenDocument;
  return (
    <Content key={`${userId}:${props.node.id}`} userId={userId} {...props} />
  );
};

type Connection = ReturnType<typeof useServerConnection>;

const WebPage = (props: DocumentProps & { userId: string }) => {
  const connection = useServerConnection();
  return <OpenDocument {...props} connection={connection} />;
};

const usePagePresence = (
  connection: Connection | undefined,
  userId: string,
  documentId: string,
  needsCheck: boolean,
  localNew: boolean
) => {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const [reply, setReply] = useState<{
    result: DocumentPresence;
    checkedAt?: number;
  }>();
  const request = useRef<Promise<DocumentPresence> | null>(null);
  const checked = useRef(false);
  const lastAttempt = useRef(0);

  useEffect(() => {
    if (connection !== 'connected') {
      setReply((previous) =>
        previous?.result === 'denied' ? previous : undefined
      );
    }
    return () => {
      request.current = null;
      checked.current = false;
    };
  }, [connection]);

  useEffect(() => {
    if (connection !== 'connected' || localNew) return;
    const manual = lastAttempt.current !== attempt;
    lastAttempt.current = attempt;
    if (request.current || (!manual && (!needsCheck || checked.current)))
      return;
    checked.current = true;
    const pending = window.colanode.executeQuery({
      type: 'document.presence',
      userId,
      documentId,
    });
    request.current = pending;
    const finish = (result: DocumentPresence) => {
      if (request.current !== pending) return;
      request.current = null;
      const checkedAt = typeof result === 'object' ? Date.now() : undefined;
      setReply((previous) =>
        previous?.result === 'denied' && result === 'unavailable'
          ? previous
          : { result, checkedAt }
      );
    };
    void pending.then(finish, () => finish('unavailable'));
  }, [connection, userId, documentId, needsCheck, localNew, attempt]);
  return connection
    ? { connection, ...reply, retry: localNew ? undefined : retry }
    : undefined;
};

const OpenDocument = ({
  node,
  canEdit,
  locked,
  autoFocus,
  userId,
  connection,
}: DocumentProps & { userId: string; connection?: Connection }) => {
  const isWeb = useApp().type === 'web';
  const publishPageSync = usePublishPageSync();
  const {
    online: deviceOnline,
    editFailed,
    readBlocked,
  } = useDocumentSync(userId, node.id);
  const notSaved = useBodyNotSaved(userId, node.id);
  const outboxQuery = useLiveQuery(
    { type: 'document.outbox.get', documentId: node.id, userId },
    { enabled: isWeb, gcTime: 0 }
  );
  const documentStateQuery = useLiveQuery(
    { type: 'document.state.get', documentId: node.id, userId },
    { gcTime: 0 }
  );
  const documentUpdatesQuery = useLiveQuery({
    type: 'document.updates.list',
    documentId: node.id,
    userId,
  });

  const state = documentStateQuery.data ?? null;
  const updates = documentUpdatesQuery.data ?? [];
  const readFailed =
    (documentStateQuery.isError && documentStateQuery.data === undefined) ||
    (documentUpdatesQuery.isError && documentUpdatesQuery.data === undefined);
  const hasLocal = !!state || updates.length > 0;
  const waiting =
    documentStateQuery.isPending || documentUpdatesQuery.isPending;
  const localNew = !isNodeSynced(node) && !node.hasDocument;
  const check = usePagePresence(
    connection,
    userId,
    node.id,
    !hasLocal && !waiting && !readFailed,
    localNew
  );
  const online = check ? check.connection !== 'disconnected' : deviceOnline;
  const firstReadRecorded = useRef(false);
  useEffect(() => {
    const record = window.colanode?.recordDocumentRead;
    if (!record || firstReadRecorded.current) return;
    if (readFailed) record('error');
    else if (waiting) return;
    else if (hasLocal) record('hit');
    else if (!node.hasDocument) record('noLocalEvidence');
    else record(online ? 'pending' : 'miss');
    firstReadRecorded.current = true;
  }, [hasLocal, waiting, node.hasDocument, online, readFailed]);
  const denied = check?.result === 'denied';
  const remote =
    check?.connection === 'connected' && typeof check.result === 'object'
      ? check.result
      : undefined;
  const verifiedEmpty =
    !!remote &&
    remote.revision === null &&
    !hasLocal &&
    !waiting &&
    !readFailed &&
    !documentStateQuery.isError &&
    !documentUpdatesQuery.isError &&
    !readBlocked &&
    !editFailed &&
    !outboxQuery.isError &&
    !node.hasDocument &&
    outboxQuery.data === false;
  // Never tear down a mounted editor just because a background check restarted.
  const [opened, setOpened] = useState(false);
  const loading =
    waiting ||
    (!hasLocal && (check ? !localNew && !verifiedEmpty : !!node.hasDocument));
  const showEditor =
    !denied && ((!loading && !readFailed) || (!!check && opened));
  useEffect(() => {
    if (showEditor) setOpened(true);
    else if (denied) setOpened(false);
  }, [showEditor, denied]);
  const atRevision =
    !!state &&
    /^\d+$/.test(state.revision) &&
    remote?.revision != null &&
    BigInt(state.revision) >= BigInt(remote.revision);
  const body: ActivePageSync['body'] = denied
    ? 'denied'
    : readFailed ||
        readBlocked ||
        (check &&
          !hasLocal &&
          (outboxQuery.isError ||
            (remote?.revision === null && node.hasDocument)))
      ? 'failed'
      : verifiedEmpty
        ? 'empty'
        : hasLocal
          ? online && (remote?.revision == null || atRevision)
            ? 'ready'
            : 'local'
          : remote?.revision != null
            ? 'waiting'
            : localNew
              ? 'local'
              : check?.connection === 'disconnected' ||
                  check?.result === 'unavailable'
                ? 'unavailable'
                : 'loading';
  useEffect(() => {
    window.colanode?.markRenderStage?.(
      readFailed || denied
        ? 'document-read-error'
        : loading
          ? 'document-loading'
          : 'document-ready'
    );
  }, [loading, readFailed, denied]);

  const pending = outboxQuery.data === true;
  let status: SyncIndicatorState | null = null;
  if (denied) {
    status = {
      kind: 'failed',
      message: 'This page is unavailable or you no longer have access.',
    };
  } else if (notSaved) {
    // Before what waits to be sent: this did not even get that far.
    status = {
      kind: 'failed',
      message: 'Your latest changes are not saved.',
    };
  } else if (check && body === 'unavailable' && online) {
    status = {
      kind: 'failed',
      message:
        'Could not check the server. No body is available on this device.',
    };
  } else if (check && !online) {
    status = {
      kind: 'offline',
      message: pending
        ? 'Disconnected. Changes are waiting on this device.'
        : hasLocal || localNew
          ? 'Disconnected. Working locally.'
          : 'Disconnected. No saved body is available on this device.',
    };
  } else if (check && body === 'waiting') {
    status = {
      kind: 'loading',
      message:
        'The server has a saved body. Waiting for it to arrive on this device…',
    };
  } else if (check && body === 'failed') {
    status = {
      kind: 'failed',
      message: 'Could not verify saved content on this device.',
    };
  } else if (check && verifiedEmpty) {
    status = {
      kind: 'confirmed',
      message: 'The server confirmed this page has no saved body.',
    };
  } else if (!online && pending) {
    status = {
      kind: 'offline',
      message: 'Offline. Changes are on this device and waiting to sync.',
    };
  } else if (!online && (loading || readFailed)) {
    status = {
      kind: 'offline',
      message: 'Offline. Saved content is not available on this device yet.',
    };
  } else if (!online) {
    status = { kind: 'offline', message: 'Offline' };
  } else if (readFailed || readBlocked) {
    status = { kind: 'failed', message: 'Could not sync saved content.' };
  } else if (loading) {
    status = { kind: 'loading', message: 'Syncing saved content…' };
  } else if (editFailed) {
    status = { kind: 'failed', message: 'Some changes failed to sync.' };
  } else if (pending) {
    status = {
      kind: 'pending',
      message: 'Changes are on this device and waiting to sync.',
    };
  }

  const kind = status?.kind;
  const message = status?.message;
  const edits: ActivePageSync['edits'] =
    editFailed || notSaved
      ? 'failed'
      : pending
        ? 'pending'
        : outboxQuery.data === false && !outboxQuery.isError
          ? 'clear'
          : 'unknown';
  const checkedAt = check?.checkedAt;
  const retry = check?.retry;
  const isPage = node.type === 'page';
  useEffect(() => {
    if (!isPage || !publishPageSync) return;
    publishPageSync({
      pageId: node.id,
      kind,
      message,
      body,
      edits,
      checkedAt,
      retry,
    });
    return () => publishPageSync(null);
  }, [
    publishPageSync,
    isPage,
    node.id,
    kind,
    message,
    body,
    edits,
    checkedAt,
    retry,
  ]);

  return (
    <>
      <div
        className={showEditor ? 'flex min-h-5 items-start' : undefined}
        title={status?.kind === 'pending' ? status.message : undefined}
      >
        {status && (
          <SyncIndicator
            {...status}
            className={
              status.kind === 'pending' && showEditor
                ? 'h-5 max-w-full min-w-0 [&>svg]:shrink-0 [&>span]:truncate'
                : undefined
            }
          />
        )}
      </div>
      {showEditor && (
        <DocumentEditor
          node={node}
          state={state}
          updates={updates}
          canEdit={canEdit}
          locked={locked}
          autoFocus={autoFocus}
        />
      )}
    </>
  );
};
