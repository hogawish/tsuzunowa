import { eq, useLiveQuery } from '@tanstack/react-db';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import type {
  SharedRecordConflict,
  SharedRecordView,
} from '@colanode/client/mutations';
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
import type {
  SaveSharedRecord,
  SharedRecordDraft,
} from '@colanode/ui/contexts/record';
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
  const [conflict, setConflict] = useState<{
    changes: SharedRecordDraft;
    current: SharedRecordConflict;
  } | null>(null);
  const pendingConflict = useRef(conflict);
  const [retrying, setRetrying] = useState(false);
  const retain = (
    changes: SharedRecordDraft,
    current = pendingConflict.current?.current
  ) => {
    if (!current) return;
    const previous = pendingConflict.current?.changes;
    const next = {
      current,
      changes: {
        name: changes.name ?? previous?.name,
        fields: { ...previous?.fields, ...changes.fields },
      },
    };
    pendingConflict.current = next;
    setConflict(next);
  };
  const clearConflict = () => {
    pendingConflict.current = null;
    setConflict(null);
    setError(null);
  };
  const { data: record } = useLiveQuery(
    (q) =>
      q
        .from({ node: workspace.collections.nodes })
        .where(({ node }) => eq(node.id, recordId))
        .findOne(),
    [workspace.collections.nodes, recordId]
  );
  const rootId = database.partialShare?.rootId;
  const send = async (
    patch: Parameters<SaveSharedRecord>[0],
    retry = false
  ) => {
    if (!rootId || !database.partialShare?.canEdit || database.isLocked)
      throw new Error('This row is view only.');
    if (!retry && pendingConflict.current) {
      retain(patch);
      throw new Error('Review your unsaved changes before saving again.');
    }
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
      if (result.output.action === 'edit-shared-record-conflict') {
        retain(patch, result.output.current);
        throw new Error(
          'Someone else changed this row first. Your changes are still in the inputs.'
        );
      }
      if (result.output.action !== 'edit-shared-record')
        throw new Error('Could not save the record.');
      const { revision } = result.output;
      database.partialShare?.saved(recordId, patch, revision);
      if (retry) clearConflict();
      return revision;
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not save the record.'
      );
      // Shows what is stored now, next to what was not saved.
      database.partialShare?.reload();
      throw cause;
    }
  };
  const save: SaveSharedRecord | undefined =
    rootId && database.partialShare?.canEdit && !retrying ? send : undefined;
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
        clearConflict();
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
            {conflict && (
              <div className="space-y-2 rounded-md border p-2 text-sm">
                <p>Current saved values</p>
                {conflict.changes.name !== undefined && (
                  <p>Title: {conflict.current.name || 'Unnamed'}</p>
                )}
                {database.fields
                  .filter(({ id }) =>
                    Object.hasOwn(conflict.changes.fields, id)
                  )
                  .map((field) => {
                    const { id, name, type } = field;
                    const value = Object.hasOwn(conflict.current.fields, id)
                      ? conflict.current.fields[id]
                      : record.fields[id];
                    const shown = !value
                      ? 'Empty'
                      : type === 'collaborator' || type === 'relation'
                        ? 'Saved selection'
                        : type === 'select' && value.type === 'string'
                          ? (field.options?.[value.value]?.name ??
                            'Unavailable option')
                          : type === 'multi_select' &&
                              value.type === 'string_array'
                            ? value.value
                                .map(
                                  (id) =>
                                    field.options?.[id]?.name ??
                                    'Unavailable option'
                                )
                                .join(', ')
                            : value.type === 'string_array'
                              ? 'Saved selection'
                              : String(value.value);
                    return (
                      <p key={id}>
                        {name}: {shown}
                      </p>
                    );
                  })}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={retrying}
                  onClick={clearConflict}
                >
                  Use saved values
                </Button>
                {save && (
                  <Button
                    size="sm"
                    onClick={async () => {
                      setRetrying(true);
                      try {
                        await send(
                          {
                            ...conflict.changes,
                            expectedRevision: conflict.current.revision,
                          },
                          true
                        );
                      } catch {
                        /* The draft and error stay visible. */
                      } finally {
                        setRetrying(false);
                      }
                    }}
                  >
                    Save my changes
                  </Button>
                )}
              </div>
            )}
            <RecordProvider
              record={record}
              role="viewer"
              saveSharedRecord={save}
              sharedDraft={
                conflict ? { ...conflict, change: retain } : undefined
              }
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
