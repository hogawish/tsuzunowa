import { eq, useLiveQuery } from '@tanstack/react-db';
import { Link } from '@tanstack/react-router';
import { isEqual } from 'lodash-es';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';

import type {
  SharedRecordConflict,
  SharedRecordView,
} from '@colanode/client/mutations';
import type { PageExportSnapshot } from '@colanode/core';
import { SharedPageDocument } from '@colanode/ui/components/pages/shared-page-document';
import {
  SharedPageEditor,
  type SharedPageEditorHandle,
} from '@colanode/ui/components/pages/shared-page-editor';
import { RecordAttributes } from '@colanode/ui/components/records/record-attributes';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { Button } from '@colanode/ui/components/ui/button';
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
import { SharedDraftsContext } from '@colanode/ui/contexts/shared-drafts';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useCreateSharedChild } from '@colanode/ui/hooks/use-create-shared-child';
import {
  readSharedRecord,
  saveSharedPage,
} from '@colanode/ui/lib/shared-page-save';

const nothingTyped: SharedRecordDraft = { fields: {} };

/** The later ones win. */
const joinDrafts = (...drafts: (SharedRecordDraft | undefined)[]) =>
  drafts.reduce<SharedRecordDraft>(
    (joined, draft) => ({
      name: draft?.name ?? joined.name,
      fields: { ...joined.fields, ...draft?.fields },
    }),
    nothingTyped
  );

const OpenRecordContext = createContext<
  ((recordId: string, button: HTMLElement) => void) | null
>(null);

/**
 * Holds the record that is open outside the rows. A row leaves the screen when
 * somebody adds rows above it or when an edit takes it out of the filter, and
 * a record that is being edited must not close with it.
 */
export const SharedRecordDialogHost = ({
  children,
}: {
  children: ReactNode;
}) => {
  const [recordId, setRecordId] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const open = useCallback((id: string, button: HTMLElement) => {
    opener.current = button;
    setRecordId(id);
  }, []);
  return (
    <OpenRecordContext.Provider value={open}>
      {children}
      {recordId && (
        <RecordDialog
          key={recordId}
          recordId={recordId}
          initialOpen
          opener={opener}
          onClose={() => setRecordId(null)}
          className="sr-only"
        >
          Open record
        </RecordDialog>
      )}
    </OpenRecordContext.Provider>
  );
};

interface SharedRecordDialogProps {
  recordId: string;
  initialOpen?: boolean;
  onClose?: () => void;
  children: ReactNode;
  className?: string;
}

export const SharedRecordDialog = (props: SharedRecordDialogProps) => {
  const open = useContext(OpenRecordContext);
  const { recordId, initialOpen, children, className } = props;
  if (!open || initialOpen) return <RecordDialog {...props} />;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      className={className}
      data-export-preserve-content
      onClick={(event) => open(recordId, event.currentTarget)}
    >
      {children}
    </button>
  );
};

const RecordDialog = ({
  recordId,
  initialOpen = false,
  opener,
  onClose,
  children,
  className,
}: SharedRecordDialogProps & {
  /** What the focus goes back to, when the button is not the one below. */
  opener?: RefObject<HTMLElement | null>;
}) => {
  const database = useDatabase();
  const workspace = useWorkspace();
  const childrenAdd = useCreateSharedChild(workspace.userId);
  const bodyRevision = useRef<string | null>(null);
  const bodyEditor = useRef<SharedPageEditorHandle | null>(null);
  /** Counts the bodies that came from the server, each for a new editor. */
  const [bodyCount, setBodyCount] = useState(0);
  const closing = useRef(false);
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
  /** What was typed here and is not known to be saved. */
  const typed = useRef(nothingTyped);
  const hold = (changes: SharedRecordDraft, current: SharedRecordConflict) => {
    pendingConflict.current = { changes, current };
    setConflict(pendingConflict.current);
  };
  /** Keeps a change that was not saved, with all that was typed after it. */
  const retain = (
    unsaved: SharedRecordDraft,
    current = pendingConflict.current?.current
  ) => {
    if (!current) return;
    const { name, fields } = unsaved;
    hold(
      joinDrafts(
        { name, fields },
        typed.current,
        pendingConflict.current?.changes
      ),
      current
    );
  };
  const clearConflict = () => {
    typed.current = nothingTyped;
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
      else {
        const { name, fields } = typed.current;
        typed.current = {
          name: name === patch.name ? undefined : name,
          fields: Object.fromEntries(
            Object.entries(fields).filter(
              ([id, value]) =>
                !Object.hasOwn(patch.fields, id) ||
                !isEqual(value, patch.fields[id])
            )
          ),
        };
      }
      return revision;
    } catch (cause) {
      const stored = database.partialShare?.stored(recordId);
      if (!pendingConflict.current && stored?.type === 'record')
        retain(patch, {
          revision: stored.serverRevision,
          name: stored.name,
          fields: stored.fields,
        });
      setError(
        cause instanceof Error ? cause.message : 'Could not save the record.'
      );
      // Shows what is stored now, next to what was not saved.
      database.partialShare?.reload();
      throw cause;
    }
  };
  const canWrite =
    !!rootId && !!database.partialShare?.canEdit && !database.isLocked;
  const save: SaveSharedRecord | undefined =
    canWrite && !retrying ? send : undefined;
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

  useEffect(() => {
    if (!open || !rootId || !inDatabase) return;
    let active = true;
    const timer = window.setInterval(async () => {
      if (bodyEditor.current?.hasUnsaved()) return;
      const before = bodyRevision.current;
      const next = await readSharedRecord(
        workspace.userId,
        recordId,
        rootId,
        database.id
      );
      if (
        !active ||
        !next ||
        bodyEditor.current?.hasUnsaved() ||
        // Saved in the meantime, so that the answer can be from before that.
        bodyRevision.current !== before
      )
        return;
      setSnapshot((shown) => {
        // Nothing is shown when it could not be read at first.
        if (!shown) return next;
        if (!('canEditBody' in shown)) return shown;
        const isSame =
          next.revision === shown.revision || next.revision === before;
        const view = isSame ? { ...next, content: shown.content } : next;
        return isEqual(view, shown) ? shown : view;
      });
      if (next.revision !== before) {
        bodyRevision.current = next.revision;
        setBodyCount((count) => count + 1);
      }
    }, 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [open, rootId, inDatabase, workspace.userId, recordId, database.id]);

  const holdDraft = useContext(SharedDraftsContext);
  useEffect(() => {
    if (!open) return;
    return holdDraft?.(
      () =>
        !!pendingConflict.current ||
        !!bodyEditor.current?.hasUnsaved() ||
        typed.current.name !== undefined ||
        Object.keys(typed.current.fields).length > 0
    );
  }, [open, holdDraft]);

  const show = (next: boolean) => {
    closing.current = false;
    setSnapshot(null);
    setError(null);
    clearConflict();
    setUnsupported(false);
    setLoading(next);
    setOpen(next);
    if (!next) onClose?.();
  };
  /** The text is saved first. Who closes it once more is asked. */
  const mayClose = () => {
    const isSaving = !!bodyEditor.current?.hasUnsaved();
    if (!isSaving && !pendingConflict.current) return true;
    if (isSaving && !pendingConflict.current && !closing.current) {
      closing.current = true;
      return false;
    }
    return window.confirm('Changes are still unsaved. Close this row?');
  };

  if (!inDatabase) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next || mayClose()) show(next);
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
      <DialogContent
        className="max-h-[85dvh] w-[95vw] max-w-none overflow-y-auto sm:max-w-3xl"
        onCloseAutoFocus={(event) => {
          if (!opener?.current) return;
          event.preventDefault();
          opener.current.focus({ preventScroll: true });
        }}
      >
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
                conflict
                  ? {
                      ...conflict,
                      change: (changes) => {
                        const held = pendingConflict.current;
                        if (held)
                          hold(joinDrafts(held.changes, changes), held.current);
                      },
                    }
                  : undefined
              }
              onSharedEdit={
                save &&
                ((changes) => {
                  typed.current = joinDrafts(typed.current, changes);
                })
              }
              isSharedView={!!rootId}
            >
              <RecordAttributes />
            </RecordProvider>
            {canWrite && !record.locked && (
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
                        : (previous ?? next)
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
                        key={bodyCount}
                        ref={bodyEditor}
                        onSaved={() => {
                          if (closing.current && mayClose()) show(false);
                        }}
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
