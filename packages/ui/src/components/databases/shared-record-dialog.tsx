import { useEffect, useState, type ReactNode } from 'react';

import type { PageExportSnapshot } from '@colanode/core';
import { SharedPageDocument } from '@colanode/ui/components/pages/shared-page-document';
import { RecordAttributes } from '@colanode/ui/components/records/record-attributes';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '@colanode/ui/components/ui/dialog';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const SharedRecordDialog = ({
  recordId,
  initialOpen = false,
  onClose,
  children,
  className,
}: {
  recordId: string;
  initialOpen?: boolean;
  onClose?: () => void;
  children: ReactNode;
  className?: string;
}) => {
  const database = useDatabase();
  const workspace = useWorkspace();
  const [open, setOpen] = useState(initialOpen);
  const [snapshot, setSnapshot] = useState<PageExportSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const record = workspace.collections.nodes.get(recordId);
  const inDatabase =
    record?.type === 'record' &&
    record.parentId === database.id &&
    record.databaseId === database.id;

  useEffect(() => {
    if (!open || !inDatabase) return;
    let active = true;
    setSnapshot(null);
    setLoading(true);
    void window.colanode
      .executeMutation({
        type: 'page.share',
        action: 'read-export',
        userId: workspace.userId,
        pageId: recordId,
      })
      .then((result) => {
        if (!active) return;
        setSnapshot(
          result.success &&
            result.output.action === 'read-export' &&
            result.output.snapshot.kind === 'record' &&
            result.output.snapshot.id === recordId
            ? result.output.snapshot
            : null
        );
      })
      .catch(() => {
        if (active) setSnapshot(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, inDatabase, recordId, workspace.userId]);

  if (!inDatabase) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setSnapshot(null);
        setLoading(next);
        setOpen(next);
        if (!next) onClose?.();
      }}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          className={className}
          data-export-preserve-content
        >
          {children}
        </button>
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] w-[95vw] max-w-none overflow-y-auto sm:max-w-3xl">
        <DialogTitle>{record.name || 'Unnamed'}</DialogTitle>
        {loading ? (
          <p role="status">Loading record…</p>
        ) : !snapshot ? (
          <p role="alert">This record is unavailable.</p>
        ) : (
          <article className="space-y-4">
            <RecordProvider record={record} role="viewer">
              <RecordAttributes />
            </RecordProvider>
            <SharedPageDocument
              pageId={recordId}
              content={snapshot.content}
              files={snapshot.files}
            />
          </article>
        )}
      </DialogContent>
    </Dialog>
  );
};
