import '@colanode/ui/styles/editor.css';

import { useBlocker } from '@tanstack/react-router';
import { UndoRedo } from '@tiptap/extensions';
import { EditorContent, useEditor, type JSONContent } from '@tiptap/react';
import { isEqual } from 'lodash-es';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from 'react';
import { toast } from 'sonner';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import { getBlockIndent, type RichTextContent } from '@colanode/core';
import { ContainerIcons } from '@colanode/ui/components/documents/container-icons';
import { DocumentBlockMenu } from '@colanode/ui/components/documents/document-block-menu';
import { Button } from '@colanode/ui/components/ui/button';
import { sharedDocumentEditorClass } from '@colanode/ui/editor/classes';
import {
  BlockquoteCommand,
  ContainerCommand,
  BulletListCommand,
  CodeBlockCommand,
  DividerCommand,
  Heading1Command,
  Heading2Command,
  Heading3Command,
  OrderedListCommand,
  ParagraphCommand,
  TableCommand,
  TodoCommand,
  ToggleCommand,
  ToggleHeadingCommands,
  TwoColumnsCommand,
  ThreeColumnsCommand,
} from '@colanode/ui/editor/commands';
import {
  createExternalReferenceCommand,
  ExternalReferenceDialog,
  type ExternalReferenceRequest,
} from '@colanode/ui/editor/commands/external-reference';
import {
  AtMenuExtension,
  AutoJoiner,
  BlockIndentExtension,
  BlockSelectionExtension,
  BlockquoteNode,
  BoldMark,
  BulletListNode,
  CodeBlockNode,
  CodeMark,
  ColorMark,
  CommanderExtension,
  DividerNode,
  DocumentNode,
  DropcursorExtension,
  EmbeddedDatabaseExtension,
  HardBreakNode,
  Heading1Node,
  Heading2Node,
  Heading3Node,
  HighlightMark,
  IdExtension,
  KeptAttrsExtension,
  ItalicMark,
  LinkMark,
  ListItemNode,
  ListKeymapExtension,
  Markdown,
  OrderedListNode,
  ParserExtension,
  ParagraphNode,
  PlaceholderExtension,
  StrikethroughMark,
  TabKeymapExtension,
  TableCellNode,
  TableHeaderNode,
  TableNode,
  TableRowNode,
  TaskItemNode,
  TaskListNode,
  TextAlignExtension,
  TextNode,
  ToggleNode,
  ColumnListNode,
  ColumnNode,
  UnderlineMark,
} from '@colanode/ui/editor/extensions';
import { ForeignEditsExtension } from '@colanode/ui/editor/extensions/foreign-edits';
import { sharedPageReferenceNodes } from '@colanode/ui/editor/extensions/shared-page-reference';
import { ReplaceAcrossBlocksExtension } from '@colanode/ui/editor/extensions/replace-across-blocks';
import { ActionMenu, ToolbarMenu } from '@colanode/ui/editor/menus';
import { keepUnknownAttrs } from '@colanode/ui/lib/kept-attrs';
import {
  NotSavedYetError,
  referenceTypes,
} from '@colanode/ui/lib/shared-page-save';

export type SharedPageEditorHandle = {
  /** Whether anything on screen is not on the server for sure. */
  hasUnsaved: () => boolean;
  /** Tries at once what waits to be tried again. */
  saveNow: () => void;
};

const RETRY_DELAYS = [1000, 3000, 10_000, 30_000];
// The first one mostly works. Nobody has to hear of what took a second.
const FAILURES_UNTIL_TOLD = 2;

interface SharedPageEditorProps {
  ref?: Ref<SharedPageEditorHandle>;
  pageId: string;
  content: RichTextContent;
  /** Resolves to whether the page is locked now. */
  onSave: (content: RichTextContent) => Promise<boolean>;
  /** Called when everything on screen is saved. */
  onSaved?: () => void;
  /** Called once all that was typed before the lock is saved. */
  onLocked: () => void;
  onUnsupported: () => void;
}

export const SharedPageEditor = ({
  ref,
  pageId,
  content,
  onSave,
  onSaved,
  onLocked,
  onUnsupported,
}: SharedPageEditorProps) => {
  const [externalReference, setExternalReference] =
    useState<ExternalReferenceRequest | null>(null);
  const [pending, setPending] = useState<JSONContent | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [locked, setLocked] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const referencePlacement = useRef(
    Object.values(content.blocks).filter((block) =>
      referenceTypes.has(block.type)
    )
  );
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const indexes = useRef(
    new Map(Object.values(content.blocks).map(({ id, index }) => [id, index]))
  );
  const [saved, setSaved] = useState<JSONContent | null>(null);
  const lastAttempt = useRef<JSONContent | null>(null);
  const failures = useRef(0);
  const [isWaiting, setIsWaiting] = useState(false);
  const saveNow = useCallback(() => {
    lastAttempt.current = null;
    setPending((value) => value && { ...value });
  }, []);

  const editor = useEditor({
    extensions: [
      IdExtension,
      BlockIndentExtension,
      TextAlignExtension,
      KeptAttrsExtension,
      BlockSelectionExtension.configure({ keepsReferences: true }),
      ParserExtension,
      ForeignEditsExtension,
      Markdown,
      DocumentNode,
      ...sharedPageReferenceNodes,
      EmbeddedDatabaseExtension,
      ToggleNode,
      ColumnListNode,
      ColumnNode,
      TextNode,
      ParagraphNode,
      HardBreakNode,
      Heading1Node,
      Heading2Node,
      Heading3Node,
      BlockquoteNode,
      CodeBlockNode,
      BulletListNode,
      TabKeymapExtension,
      ReplaceAcrossBlocksExtension,
      ListItemNode,
      ListKeymapExtension,
      OrderedListNode,
      PlaceholderExtension.configure({
        message: "Write something or '/' for commands",
      }),
      TaskListNode,
      TaskItemNode,
      TableNode,
      TableRowNode,
      TableCellNode,
      TableHeaderNode,
      DividerNode,
      LinkMark,
      DropcursorExtension,
      AutoJoiner,
      UndoRedo,
      CommanderExtension.configure({
        commands: [
          ParagraphCommand,
          Heading1Command,
          Heading2Command,
          Heading3Command,
          BlockquoteCommand,
          ContainerCommand,
          BulletListCommand,
          CodeBlockCommand,
          OrderedListCommand,
          TableCommand,
          DividerCommand,
          TodoCommand,
          ToggleCommand,
          ...ToggleHeadingCommands,
          TwoColumnsCommand,
          ThreeColumnsCommand,
          createExternalReferenceCommand(setExternalReference),
        ],
      }),
      // Dates only: this reader may not have the pages around this one.
      AtMenuExtension,
      BoldMark,
      ItalicMark,
      UnderlineMark,
      StrikethroughMark,
      CodeMark,
      HighlightMark,
      ColorMark,
    ],
    // The body is read once the editor knows which attributes there are.
    onBeforeCreate: ({ editor }) => {
      const body = buildEditorContent(pageId, content);
      try {
        editor.options.content = keepUnknownAttrs(editor.schema, body);
      } catch {
        setUnsupported(true);
      }
    },
    enableContentCheck: true,
    onContentError: () => setUnsupported(true),
    onCreate: ({ editor }) => {
      const initial = editor.getJSON();
      try {
        const blocks = mapContentsToBlocks(
          pageId,
          initial.content ?? [],
          indexes.current
        );
        if (
          [...indexes.current.keys()].some((id) => !Object.hasOwn(blocks, id))
        ) {
          setUnsupported(true);
          return;
        }
        setSaved(initial);
      } catch {
        setUnsupported(true);
      }
    },
    editorProps: {
      attributes: { class: sharedDocumentEditorClass, spellCheck: 'false' },
    },
    shouldRerenderOnTransaction: false,
    onUpdate: ({ editor, transaction }) => {
      if (transaction.docChanged) setPending(editor.getJSON());
    },
  });

  const dirty = pending !== null && (saving || !isEqual(pending, saved));
  useImperativeHandle(
    ref,
    () => ({
      // Read from the editor: the last letters may not have been rendered yet.
      hasUnsaved: () =>
        !!editor &&
        !editor.isDestroyed &&
        saved !== null &&
        (saving || editor.view.composing || !isEqual(editor.getJSON(), saved)),
      saveNow: () => {
        if (isWaiting) saveNow();
      },
    }),
    [editor, isWaiting, saveNow, saved, saving]
  );
  useEffect(() => {
    if (!isWaiting) return;
    const delay =
      RETRY_DELAYS[Math.min(failures.current, RETRY_DELAYS.length) - 1];
    const timer = window.setTimeout(saveNow, delay);
    window.addEventListener('online', saveNow);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('online', saveNow);
    };
  }, [isWaiting, saveNow]);

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const isSaved = pending !== null && !dirty;
  useEffect(() => {
    if (isSaved) onSavedRef.current?.();
  }, [isSaved]);
  useBlocker({
    enableBeforeUnload: dirty,
    shouldBlockFn: ({ current, next }) =>
      dirty &&
      current.pathname !== next.pathname &&
      !window.confirm('Changes are still unsaved. Leave this page?'),
  });

  useEffect(() => {
    if (unsupported || !saved || !pending || saving) return;
    if (isEqual(pending, saved)) {
      setError('');
      return;
    }
    if (lastAttempt.current === pending) return;

    const timer = window.setTimeout(async () => {
      lastAttempt.current = pending;
      setSaving(true);
      setIsWaiting(false);
      try {
        const blocks = mapContentsToBlocks(
          pageId,
          pending.content ?? [],
          indexes.current
        );
        if (
          referencePlacement.current.some((reference) => {
            const current = blocks[reference.id];
            return (
              !current ||
              current.parentId !== reference.parentId ||
              current.index !== reference.index ||
              getBlockIndent(current.attrs) !== getBlockIndent(reference.attrs)
            );
          })
        ) {
          throw new Error(
            'Undo the move or removal of the embedded item to save this page.'
          );
        }
        const editable = Object.fromEntries(
          Object.entries(blocks).filter(
            ([, block]) => !referenceTypes.has(block.type)
          )
        );
        const lockedNow = await saveRef.current({
          type: 'rich_text',
          blocks: editable,
        });
        indexes.current = new Map(
          Object.values(blocks).map(({ id, index }) => [id, index])
        );
        setSaved(pending);
        failures.current = 0;
        setError('');
        if (lockedNow) setLocked(true);
      } catch (cause) {
        failures.current++;
        const willRetry = cause instanceof NotSavedYetError;
        setIsWaiting(willRetry);
        if (!willRetry)
          setError(
            cause instanceof Error ? cause.message : 'Could not save the page.'
          );
        else if (failures.current >= FAILURES_UNTIL_TOLD)
          setError(
            'Your latest changes are not saved yet. Trying again automatically. Keep this page open.'
          );
      } finally {
        setSaving(false);
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [pageId, pending, saved, saving, unsupported]);

  const onLockedRef = useRef(onLocked);
  onLockedRef.current = onLocked;
  const [stopped, setStopped] = useState(false);
  useEffect(() => {
    if (!locked || !editor?.isEditable) return;
    const stop = () => {
      editor.setEditable(false, false);
      editor.view.dispatch(editor.state.tr);
      setStopped(true);
    };
    if (!editor.view.composing) {
      stop();
      return;
    }
    // Stopped in the middle, the text being composed would be cut short.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const composed = () => {
      timer = setTimeout(stop, 0);
    };
    const { dom } = editor.view;
    dom.addEventListener('compositionend', composed, { once: true });
    return () => {
      clearTimeout(timer);
      dom.removeEventListener('compositionend', composed);
    };
  }, [locked, editor]);
  useEffect(() => {
    if (!stopped || dirty) return;
    toast.info('This page was locked. What you typed before is saved.');
    onLockedRef.current();
  }, [stopped, dirty]);

  useEffect(() => {
    if (unsupported) onUnsupported();
  }, [unsupported, onUnsupported]);

  if (unsupported) {
    return (
      <p role="alert" className="text-sm text-destructive">
        This page contains blocks this editor cannot open.
      </p>
    );
  }

  return (
    <>
      {editor && (
        <>
          <ToolbarMenu editor={editor} />
          <ActionMenu editor={editor} documentId={pageId} />
        </>
      )}
      <DocumentBlockMenu editor={editor} documentId={pageId}>
        <EditorContent editor={editor} />
      </DocumentBlockMenu>
      {editor && <ContainerIcons editor={editor} />}
      {externalReference && (
        <ExternalReferenceDialog
          request={externalReference}
          onClose={() => setExternalReference(null)}
        />
      )}
      <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
        {error ? (
          <>
            <p role="alert" className="text-destructive">
              {error}
            </p>
            {dirty && (
              <Button size="sm" variant="ghost" onClick={saveNow}>
                Retry save
              </Button>
            )}
          </>
        ) : (
          <p role="status">{dirty ? 'Saving changes…' : 'Changes saved'}</p>
        )}
      </div>
    </>
  );
};
