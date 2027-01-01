import { eq, useLiveQuery } from '@tanstack/react-db';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import type { SharedRecordView } from '@colanode/client/mutations';
import type { PageExportSnapshot } from '@colanode/core';
import { SharedPageDocument } from '@colanode/ui/components/pages/shared-page-document';
import { SharedPageEditor } from '@colanode/ui/components/pages/shared-page-editor';
import { RecordAttributes } from '@colanode/ui/components/records/record-attributes';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '@colanode/ui/components/ui/dialog';
import { useDatabase } from '@colanode/ui/contexts/database';
import type { SaveSharedRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useCreateSharedChild } from '@colanode/ui/hooks/use-create-shared-child';
import {
  readSharedRecord,
  saveSharedPage,
} from '@colanode/ui/lib/shared-page-save';
import { Button } from '@colanode/ui/components/ui/button';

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
  const childrenAdd = useCreateSharedChild(workspace.userId);
  const bodyRevision = useRef<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [open, setOpen] = useState(initialOpen);
  const [snapshot, setSnapshot] = useState<
    PageExportSnapshot | SharedRecordView | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { data: record } = useLiveQuery(
    (q) =>
      q
        .from({ node: workspace.collections.nodes })
        .where(({ node }) => eq(node.id, recordId))
        .findOne(),
    [workspace.collections.nodes, recordId]
  );
  const rootId = database.partialShare?.rootId;
  const save: SaveSharedRecord | undefined =
    rootId && database.partialShare?.canEdit
      ? async (patch) => {
          setError(null);
          try {
            const result = await window.colanode.executeMutation({
              type: 'page.share',
              action: 'edit-shared-record',
              userId: workspace.userId,
              pageId: recordId,
              rootId,
              databaseId: database.id,
              ...patch,
            });
            if (!result.success) throw new Error(result.error.message);
            if (result.output.action !== 'edit-shared-record')
              throw new Error('Could not save the record.');
            const { revision } = result.output;
            database.partialShare?.saved(recordId, patch, revision);
            return revision;
          } catch (cause) {
            setError(
              cause instanceof Error
                ? cause.message
                : 'Could not save the record.'
            );
            // Shows what is stored now, next to what was not saved.
            database.partialShare?.reload();
            throw cause;
          }
        }
      : undefined;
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
        ...(rootId
          ? {
              action: 'read-shared-record' as const,
              rootId,
              databaseId: database.id,
            }
          : { action: 'read-export' as const }),
        userId: workspace.userId,
        pageId: recordId,
      })
      .then((result) => {
        if (!active) return;
        if (result.success && result.output.action === 'read-shared-record')
          bodyRevision.current = result.output.record.revision;
        setSnapshot(
          result.success && result.output.action === 'read-shared-record'
            ? result.output.record
            : result.success &&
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
  }, [open, inDatabase, recordId, workspace.userId, rootId, database.id]);

  if (!inDatabase) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setSnapshot(null);
        setError(null);
        setUnsupported(false);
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
            {error && <p role="alert">{error}</p>}
            <RecordProvider
              record={record}
              role="viewer"
              saveSharedRecord={save}
            >
              <RecordAttributes />
            </RecordProvider>
            {rootId && database.partialShare?.canEdit && !database.isLocked && (
              <Button
                size="sm"
                disabled={childrenAdd.busy}
                onClick={async () => {
                  if (await childrenAdd.create(rootId, recordId, 'page')) {
                    const next = await readSharedRecord(
                      workspace.userId,
                      recordId,
                      rootId,
                      database.id
                    );
                    setSnapshot((previous) =>
                      next && previous && 'canEditBody' in previous
                        ? { ...previous, pages: next.pages }
                        : next
                    );
                  }
                }}
              >
                Add page
              </Button>
            )}
            <SharedPageDocument
              pageId={recordId}
              content={snapshot.content}
              files={'files' in snapshot ? snapshot.files : []}
              renderEditor={
                rootId &&
                database.partialShare?.canEdit &&
                'canEditBody' in snapshot &&
                snapshot.canEditBody &&
                !unsupported
                  ? (content) => (
                      <SharedPageEditor
                        pageId={recordId}
                        content={content}
                        onSave={async (next) => {
                          const saved = await saveSharedPage(
                            workspace.userId,
                            recordId,
                            next,
                            bodyRevision.current,
                            rootId,
                            database.id
                          );
                          bodyRevision.current = saved.revision;
                          return saved.locked;
                        }}
                        onLocked={() => {}}
                        onUnsupported={() => setUnsupported(true)}
                      />
                    )
                  : undefined
              }
            />
            {rootId &&
              'pages' in snapshot &&
              snapshot.pages.map((page) => (
                <Link
                  key={page.id}
                  className="block text-sm underline"
                  to="/workspace/$userId/shared/$pageId"
                  params={{ userId: workspace.userId, pageId: page.id }}
                  mask={{
                    to: '/$workspaceId/shared/$pageId',
                    params: {
                      workspaceId: workspace.workspaceId,
                      pageId: page.id,
                    },
                  }}
                >
                  {page.name}
                </Link>
              ))}
          </article>
        )}
      </DialogContent>
    </Dialog>
  );
};
