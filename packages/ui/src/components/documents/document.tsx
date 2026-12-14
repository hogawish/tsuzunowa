import { FocusPosition } from '@tiptap/core';
import { useEffect } from 'react';

import { LocalNode } from '@colanode/client/types';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import {
  SyncIndicator,
  SyncIndicatorState,
} from '@colanode/ui/components/ui/sync-indicator';
import { usePublishPageSync } from '@colanode/ui/contexts/active-page-sync';
import { useApp } from '@colanode/ui/contexts/app';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDocumentSync } from '@colanode/ui/hooks/use-document-sync';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';

interface DocumentProps {
  node: LocalNode;
  canEdit: boolean;
  autoFocus?: FocusPosition;
}

export const Document = (props: DocumentProps) => {
  const { userId } = useWorkspace();
  return (
    <OpenDocument
      key={`${userId}:${props.node.id}`}
      userId={userId}
      {...props}
    />
  );
};

const OpenDocument = ({
  node,
  canEdit,
  autoFocus,
  userId,
}: DocumentProps & { userId: string }) => {
  const isWeb = useApp().type === 'web';
  const publishPageSync = usePublishPageSync();
  const { online, editFailed, readBlocked } = useDocumentSync(userId, node.id);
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
  const loading =
    documentStateQuery.isPending ||
    documentUpdatesQuery.isPending ||
    (node.hasDocument && !state && updates.length === 0);
  useEffect(() => {
    window.colanode?.markRenderStage?.(
      readFailed
        ? 'document-read-error'
        : loading
          ? 'document-loading'
          : 'document-ready'
    );
  }, [loading, readFailed]);

  const pending = outboxQuery.data === true;
  let status: SyncIndicatorState | null = null;
  if (!online && pending) {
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
  const isPage = node.type === 'page';
  useEffect(() => {
    if (!isPage || !publishPageSync) return;
    publishPageSync(
      kind && message ? { pageId: node.id, kind, message } : null
    );
    return () => publishPageSync(null);
  }, [publishPageSync, isPage, node.id, kind, message]);

  return (
    <>
      {status && <SyncIndicator {...status} />}
      {!loading && !readFailed && (
        <DocumentEditor
          node={node}
          state={state}
          updates={updates}
          canEdit={canEdit}
          autoFocus={autoFocus}
        />
      )}
    </>
  );
};
