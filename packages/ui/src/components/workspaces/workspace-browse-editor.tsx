import type { JSONContent } from '@tiptap/core';
import { sha256 } from 'js-sha256';
import { isEqual } from 'lodash-es';
import { useEffect, useRef, useState } from 'react';

import {
  MutationErrorCode,
  type WorkspaceBrowseSaveInput,
} from '@colanode/client/mutations';
import type { BrowseBody } from '@colanode/client/queries';
import type { BrowseDraftState } from '@colanode/client/types';
import type { RichTextContent } from '@colanode/core';
import { SharedPageDocument } from '@colanode/ui/components/pages/shared-page-document';
import { SharedPageEditor } from '@colanode/ui/components/pages/shared-page-editor';
import { Button } from '@colanode/ui/components/ui/button';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

interface BrowseEditorProps {
  userId: string;
  body: BrowseBody;
  paused: boolean;
  pauseMessage: string;
  onAccessChanged: () => void;
  onClose: () => void;
}

type DraftSession = { id: string; restored?: BrowseDraftState };

export const WorkspaceBrowseEditor = (props: BrowseEditorProps) => {
  const { userId, body, paused, pauseMessage, onClose } = props;
  const [session, setSession] = useState<DraftSession>();
  const [error, setError] = useState<string>();
  const { mutate, isPending } = useMutation();
  const drafts = useQuery(
    { type: 'workspace.browse', operation: 'drafts', userId, nodeId: body.id },
    { enabled: !session && !paused, retry: false, gcTime: 0 }
  );
  const summaries =
    drafts.data?.kind === 'drafts' ? drafts.data.drafts : undefined;
  useEffect(() => {
    if (!paused && !session && summaries?.length === 0)
      setSession({ id: crypto.randomUUID() });
  }, [paused, session, summaries]);

  if (session)
    return <WorkspaceBrowseDraftSession {...props} session={session} />;

  const restore = (draftId: string) => {
    setError(undefined);
    const nextId = crypto.randomUUID();
    void mutate({
      input: {
        type: 'workspace.browse.draft',
        action: 'restore',
        userId,
        documentId: body.id,
        draftId,
        nextId,
      },
      onSuccess: (result) => {
        if (result.restored)
          setSession({ id: nextId, restored: result.restored });
      },
      onError: ({ message }) => {
        setError(message);
        void drafts.refetch();
      },
    });
  };

  return (
    <section aria-label="Document drafts" className="space-y-3">
      <Button size="sm" variant="outline" onClick={onClose}>
        Back to document
      </Button>
      {paused ? (
        <p role="status">{pauseMessage}</p>
      ) : drafts.isFetching ? (
        <p role="status">Checking for local drafts…</p>
      ) : summaries ? (
        <>
          <h2 className="text-lg font-semibold">Local drafts</h2>
          {summaries.map(({ id, updatedAt }) => (
            <div key={id} className="flex flex-wrap items-center gap-3">
              <time dateTime={new Date(updatedAt).toISOString()}>
                {new Date(updatedAt).toLocaleString()}
              </time>
              <Button
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={() => restore(id)}
              >
                Restore draft
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={isPending}
                onClick={() => {
                  if (!window.confirm('Discard this local draft?')) return;
                  setError(undefined);
                  void mutate({
                    input: {
                      type: 'workspace.browse.draft',
                      action: 'discard',
                      userId,
                      documentId: body.id,
                      draftId: id,
                    },
                    onSuccess: () => void drafts.refetch(),
                    onError: ({ message }) => setError(message),
                  });
                }}
              >
                Discard draft
              </Button>
            </div>
          ))}
          <Button
            variant="outline"
            disabled={isPending}
            onClick={() => setSession({ id: crypto.randomUUID() })}
          >
            Start new edit
          </Button>
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status">Could not open local drafts.</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void drafts.refetch()}
          >
            Try again
          </Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
};

const WorkspaceBrowseDraftSession = ({
  userId,
  body,
  paused,
  pauseMessage,
  onAccessChanged,
  onClose,
  session,
}: BrowseEditorProps & { session: DraftSession }) => {
  const restored = session.restored;
  const revision = useRef(restored ? restored.revision : body.revision);
  const conflicted = useRef(restored?.conflicted);
  const [saveBlocked, setSaveBlocked] = useState(!!restored?.conflicted);
  const base =
    restored && restored.revision !== body.revision
      ? restored.base
      : body.content;
  const pendingSave = useRef<BrowseDraftState['pendingSave']>(
    restored?.pendingSave ?? null
  );
  const latestEditor = useRef<JSONContent | null>(restored?.editor ?? null);
  const writes = useRef(Promise.resolve());
  const change = useRef(0);
  const storedChange = useRef(0);
  const [dirty, setDirty] = useState(!!restored);
  const [draftStatus, setDraftStatus] = useState<
    'idle' | 'writing' | 'saved' | 'failed'
  >(restored ? 'saved' : 'idle');
  const [unsupported, setUnsupported] = useState(false);

  const local = {
    type: 'workspace.browse.draft' as const,
    userId,
    documentId: body.id,
    draftId: session.id,
  };
  const flush = () => {
    const next = writes.current.then(async () => {
      const version = change.current;
      if (version === storedChange.current) return;
      const editor = latestEditor.current;
      const input = editor
        ? {
            ...local,
            action: 'write' as const,
            draft: {
              editor,
              base,
              revision: revision.current,
              conflicted: conflicted.current,
              pendingSave: pendingSave.current,
            },
          }
        : { ...local, action: 'discard' as const };
      try {
        const result = await window.colanode.executeMutation(input);
        if (!result.success) throw new Error(result.error.message);
        storedChange.current = version;
        if (version === change.current)
          setDraftStatus(editor ? 'saved' : 'idle');
      } catch {
        setDraftStatus('failed');
      }
    });
    writes.current = next;
    return next;
  };

  const storeChange = (editor: JSONContent | null) => {
    latestEditor.current = editor;
    change.current++;
    setDraftStatus('writing');
    return flush();
  };

  const submit = async (
    input: NonNullable<BrowseDraftState['pendingSave']>
  ) => {
    const result = await window.colanode.executeMutation({
      type: 'workspace.browse.save',
      userId,
      documentId: body.id,
      operationId: input.operationId,
      revision: input.revision,
      content: input.content,
    } satisfies WorkspaceBrowseSaveInput);
    if (!result.success) {
      if (result.error.code === MutationErrorCode.DocumentSaveConflict) {
        pendingSave.current = null;
        conflicted.current = true;
        setSaveBlocked(true);
        await storeChange(latestEditor.current);
      }
      if (result.error.code === MutationErrorCode.NodeNotFound)
        onAccessChanged();
      throw new Error(result.error.message);
    }
    revision.current = result.output.revision;
    pendingSave.current = null;
  };

  const save = async (content: RichTextContent, editorState: JSONContent) => {
    if (conflicted.current)
      throw new Error('Open the latest version to start a new edit.');
    const editorHash = sha256(JSON.stringify(editorState));
    const acknowledge = () =>
      storeChange(
        isEqual(latestEditor.current, editorState) ? null : latestEditor.current
      );
    const previous = pendingSave.current;
    if (previous) {
      // A failed response may follow a committed save. Resolve that exact
      // operation before sending newer text against the next revision.
      await submit(previous);
      if (
        previous.editorHash === editorHash ||
        isEqual(previous.content, content)
      ) {
        await acknowledge();
        return;
      }
    }

    const input = {
      operationId: crypto.randomUUID(),
      revision: revision.current,
      content,
      editorHash,
    };
    pendingSave.current = input;
    await storeChange(latestEditor.current ?? editorState);
    await submit(input);
    await acknowledge();
  };

  return (
    <section aria-label="Document editor" className="space-y-3">
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          if (!dirty) {
            if (!latestEditor.current || pendingSave.current) return onClose();
            void storeChange(null).then(() => {
              if (storedChange.current === change.current) onClose();
            });
            return;
          }
          void flush().then(() => {
            if (storedChange.current === change.current) onClose();
          });
        }}
      >
        {dirty ? 'Keep draft and close' : 'Done editing'}
      </Button>
      {dirty && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            if (!window.confirm('Discard your unsaved changes?')) return;
            void storeChange(null).then(() => {
              if (storedChange.current === change.current) onClose();
            });
          }}
        >
          Discard unsaved changes
        </Button>
      )}
      {paused && <p role="status">{pauseMessage}</p>}
      {saveBlocked && !paused && (
        <p role="alert">
          This version could not be saved. Copy the changes you want to keep,
          then use Keep draft and close to reopen the latest version. Start a
          new edit to apply your changes.
        </p>
      )}
      {dirty && (
        <p role="status" className="text-sm text-muted-foreground">
          {draftStatus === 'saved'
            ? 'Draft kept on this device.'
            : draftStatus === 'failed'
              ? 'Could not keep the draft on this device. Keep this tab open.'
              : 'Keeping local draft…'}
        </p>
      )}
      {unsupported && !paused ? (
        <>
          <p role="status">
            This document contains blocks that cannot be edited here.
          </p>
          <SharedPageDocument pageId={body.id} content={body.content} />
        </>
      ) : (
        <SharedPageDocument
          pageId={body.id}
          content={base}
          renderEditor={(content) => (
            <SharedPageEditor
              pageId={body.id}
              content={content}
              onSave={save}
              onUnsupported={() => setUnsupported(true)}
              onDirtyChange={setDirty}
              suspended={paused}
              saveBlocked={saveBlocked}
              restoredDraft={restored?.editor}
              onDraftChange={(editor) => {
                void storeChange(editor);
              }}
            />
          )}
        />
      )}
    </section>
  );
};
