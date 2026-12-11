import { FocusPosition } from '@tiptap/core';

import { LocalNode } from '@colanode/client/types';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { useApp } from '@colanode/ui/contexts/app';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';

interface DocumentProps {
  node: LocalNode;
  canEdit: boolean;
  autoFocus?: FocusPosition;
}

export const Document = ({ node, canEdit, autoFocus }: DocumentProps) => {
  const workspace = useWorkspace();
  const isWeb = useApp().type === 'web';
  const outboxQuery = useLiveQuery(
    {
      type: 'document.outbox.get',
      documentId: node.id,
      userId: workspace.userId,
    },
    { enabled: isWeb, gcTime: 0 }
  );

  const documentStateQuery = useLiveQuery(
    {
      type: 'document.state.get',
      documentId: node.id,
      userId: workspace.userId,
    },
    { gcTime: 0 }
  );

  const documentUpdatesQuery = useLiveQuery({
    type: 'document.updates.list',
    documentId: node.id,
    userId: workspace.userId,
  });

  if (documentStateQuery.isPending || documentUpdatesQuery.isPending) {
    return null;
  }

  const state = documentStateQuery.data ?? null;
  const updates = documentUpdatesQuery.data ?? [];

  if (node.hasDocument && !state && updates.length === 0) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Syncing saved content…
      </p>
    );
  }

  return (
    <>
      {outboxQuery.data === true && (
        <p role="status" className="text-sm text-muted-foreground">
          Changes are on this device and waiting to sync.
        </p>
      )}
      <DocumentEditor
        key={`${workspace.userId}:${node.id}`}
        node={node}
        state={state}
        updates={updates}
        canEdit={canEdit}
        autoFocus={autoFocus}
      />
    </>
  );
};
