import { eq, useLiveQuery } from '@tanstack/react-db';
import { Link } from '@tanstack/react-router';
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

import type { SharedRecordView } from '@colanode/client/mutations';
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
import type { SaveSharedRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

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
            <RecordProvider
              record={record}
              role="viewer"
              saveSharedRecord={save}
            >
              <RecordAttributes />
            </RecordProvider>
            <SharedPageDocument
              pageId={recordId}
              content={snapshot.content}
              files={'files' in snapshot ? snapshot.files : []}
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
