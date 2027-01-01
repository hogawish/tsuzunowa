// Modified: add URL-based external-reference insertion.
import '@colanode/ui/styles/editor.css';

import {
  type Editor,
  EditorContent,
  FocusPosition,
  JSONContent,
  useEditor,
} from '@tiptap/react';
import { debounce, isEqual } from 'lodash-es';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import {
  restoreRelativeSelection,
  getRelativeSelection,
  mapContentsToBlocks,
  buildEditorContent,
} from '@colanode/client/lib';
import {
  LocalNode,
  DocumentState,
  DocumentUpdate,
} from '@colanode/client/types';
import { RichTextContent, richTextContentSchema } from '@colanode/core';
import { mergeUpdates, YDoc } from '@colanode/crdt';
import { ContainerIcons } from '@colanode/ui/components/documents/container-icons';
import { DocumentBlockMenu } from '@colanode/ui/components/documents/document-block-menu';
import {
  forgetUnreadableBody,
  UnreadableBodyNotice,
} from '@colanode/ui/components/documents/unreadable-body-notice';
import { useApp } from '@colanode/ui/contexts/app';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { sharedDocumentEditorClass } from '@colanode/ui/editor/classes';
import {
  BlockquoteCommand,
  ContainerCommand,
  BulletListCommand,
  CodeBlockCommand,
  DividerCommand,
  FileCommand,
  FolderCommand,
  Heading1Command,
  Heading2Command,
  Heading3Command,
  OrderedListCommand,
  PageCommand,
  ParagraphCommand,
  TableCommand,
  TodoCommand,
  ToggleCommand,
  ToggleHeadingCommands,
  TwoColumnsCommand,
  ThreeColumnsCommand,
  DatabaseCommand,
  DatabaseInlineCommand,
} from '@colanode/ui/editor/commands';
import {
  createExternalReferenceCommand,
  ExternalReferenceDialog,
  type ExternalReferenceRequest,
} from '@colanode/ui/editor/commands/external-reference';
import {
  createLinkedDatabaseCommand,
  LinkedDatabaseDialog,
} from '@colanode/ui/editor/commands/linked-database';
import {
  AtMenuExtension,
  BlockIndentExtension,
  BlockSelectionExtension,
  BlockquoteNode,
  BoldMark,
  BulletListNode,
  CodeBlockNode,
  CodeMark,
  ColorMark,
  CommanderExtension,
  DeleteControlExtension,
  DividerNode,
  DocumentNode,
  DropcursorExtension,
  EmbeddedDatabaseExtension,
  FileNode,
  FolderNode,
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
  OrderedListNode,
  PageNode,
  ParagraphNode,
  PlaceholderExtension,
  StrikethroughMark,
  TabKeymapExtension,
  TableNode,
  TableRowNode,
  TableHeaderNode,
  TableCellNode,
  TaskItemNode,
  TaskListNode,
  TextAlignExtension,
  TextNode,
  ToggleNode,
  ColumnListNode,
  ColumnNode,
  ColumnResizeExtension,
  TrailingNode,
  UnderlineMark,
  DatabaseNode,
  AutoJoiner,
  HardBreakNode,
  ParserExtension,
  Markdown,
} from '@colanode/ui/editor/extensions';
import { COLUMNS_RESIZED } from '@colanode/ui/editor/extensions/column-resize';
import { ForeignEditsExtension } from '@colanode/ui/editor/extensions/foreign-edits';
import { PageClipboardExtension } from '@colanode/ui/editor/extensions/page-clipboard';
import { ReplaceAcrossBlocksExtension } from '@colanode/ui/editor/extensions/replace-across-blocks';
import { ToolbarMenu, ActionMenu } from '@colanode/ui/editor/menus';
import { showDocument } from '@colanode/ui/editor/show-document';
import { BEGUN_EARLIER } from '@colanode/ui/editor/unsaved-block';
import { BLOCK_ALIGNED } from '@colanode/ui/lib/block-align';
import {
  BLOCKS_REMOVED,
  PASTE_FOLLOWS,
} from '@colanode/ui/lib/block-selection';
import {
  dropUnsavedUpdates,
  getUnsavedUpdates,
  registerOpenBody,
  reportInvalidBody,
  reportUnchangedBody,
  saveBody,
} from '@colanode/ui/lib/body-saves';
import { blockIds, readBody } from '@colanode/ui/lib/readable-body';

interface DocumentEditorProps {
  node: LocalNode;
  state: DocumentState | null | undefined;
  updates: DocumentUpdate[];
  canEdit: boolean;
  /** Nothing can be typed. What was typed before is still saved. */
  locked?: boolean;
  autoFocus?: FocusPosition;
}

const buildYDoc = (
  nodeId: string,
  state: DocumentState | null | undefined,
  updates: DocumentUpdate[]
) => {
  const ydoc = new YDoc(state?.state, nodeId);
  for (const update of updates) {
    ydoc.applyUpdate(update.data);
  }
  return ydoc;
};

/**
 * Remembers the selection while the body on screen is replaced. What others
 * wrote before the caret moves it along with the text.
 */
const keepSelection = (editor: Editor, ydoc: YDoc) => {
  const selection = getRelativeSelection(editor);
  if (!selection) return () => {};
  if (selection.type === 'node')
    return () => restoreRelativeSelection(editor, selection);
  const { anchor, head } = selection;
  const anchorPlace = ydoc.trackPlace(anchor.nodeId, anchor.offset);
  const headPlace = ydoc.trackPlace(head.nodeId, head.offset);
  return () =>
    restoreRelativeSelection(editor, {
      type: 'text',
      anchor: { ...anchor, offset: anchorPlace?.() ?? anchor.offset },
      head: { ...head, offset: headPlace?.() ?? head.offset },
    });
};

/** Makes the document say what `content` says. Null when it does already. */
const writeBody = (ydoc: YDoc, content: RichTextContent) => {
  const hasBody = !!ydoc.getObject<RichTextContent>()?.blocks;
  // Found out later, the change that makes the body would be lost.
  if (!hasBody) richTextContentSchema.parse(content);
  const changes = [
    // The body that holds the blocks is made with the first edit. It is not part
    // of that edit: undone with it, the document would not be valid, and what
    // others wrote in the body would go too.
    hasBody
      ? null
      : ydoc.update(
          richTextContentSchema,
          { type: 'rich_text', blocks: {} },
          { undoable: false }
        ),
    ydoc.update(richTextContentSchema, content),
  ].filter((change) => change !== null);
  return changes.length > 0 ? mergeUpdates(changes) : null;
};

const hasNoContent = (ydoc: YDoc) =>
  Object.values(ydoc.getObject<RichTextContent>()?.blocks ?? {}).every(
    (block) => block.type === 'paragraph' && !block.content?.length
  );

interface UndoRedoParams {
  editor: Editor;
  ydoc: YDoc;
  nodeId: string;
  userId: string;
  showBody: (editor: Editor, content: JSONContent) => void;
}

const performUndoRedo = (
  step: 'undo' | 'redo',
  { editor, ydoc, nodeId, userId, showBody }: UndoRedoParams
) => {
  const beforeContent = ydoc.getObject<RichTextContent>();
  const restoreSelection = keepSelection(editor, ydoc);
  const update = step === 'undo' ? ydoc.undo() : ydoc.redo();
  // What is typed next is not part of the step before the one just taken back.
  ydoc.closeUndoStep();

  if (!update) {
    return;
  }

  const afterContent = ydoc.getObject<RichTextContent>();

  if (isEqual(beforeContent, afterContent)) {
    return;
  }

  // The document has taken the step back already. What is saved later builds on
  // it, so this is saved whether or not it can be drawn.
  saveBody(userId, nodeId, update);

  const editorContent = buildEditorContent(nodeId, afterContent);
  // Replacing the content would leave the caret somewhere else in the text.
  showBody(editor, editorContent);
  restoreSelection();
};

export const DocumentEditor = ({
  node,
  state,
  updates,
  canEdit,
  locked = false,
  autoFocus,
}: DocumentEditorProps) => {
  const workspace = useWorkspace();
  const isWeb = useApp().type === 'web';
  const [externalReferenceRequest, setExternalReferenceRequest] =
    useState<ExternalReferenceRequest | null>(null);
  const [linkedDatabaseEditor, setLinkedDatabaseEditor] =
    useState<Editor | null>(null);

  const hasPendingChanges = useRef(false);
  // Edits that were taken out of the body again. The document here still has
  // them, and what is typed on top of them would be lost with them.
  const undoneUpdates = useRef(new Set<string>());
  const [undoneCount, setUndoneCount] = useState(0);
  // The next save is one new edit on top of what is stored, with all that is on
  // screen in it.
  const startsAnew = useRef(false);
  // What others write meanwhile waits until nothing is typed or composed. An
  // edit that is stored comes back and shows it. This is for when none does.
  const [settledCount, setSettledCount] = useState(0);
  const editingAllowed = useRef(canEdit);
  editingAllowed.current = canEdit;
  const stored = useRef({ state, updates });
  stored.current = { state, updates };
  const [initialYDoc] = useState(() => {
    const ydoc = buildYDoc(node.id, state, updates);
    // Left behind by an editor that was closed before they could be saved.
    for (const update of getUnsavedUpdates(workspace.userId, node.id))
      ydoc.applyUpdate(update);
    return ydoc;
  });
  const ydocRef = useRef<YDoc>(initialYDoc);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  // Only a part of the body is on screen. Saved, it would delete the rest.
  const isUnreadable = useRef(false);
  const [unreadable, setUnreadable] = useState(false);
  // Only a block that was on screen can have been deleted there.
  const shownIds = useRef(new Set<string>());

  const readShown = (editor: Editor, content: JSONContent) => {
    const { doc, readable } = readBody(editor.schema, content);
    isUnreadable.current = !readable;
    if (readable) for (const id of blockIds(doc)) shownIds.current.add(id);
    return doc;
  };

  const showBody = (editor: Editor, content: JSONContent) => {
    const doc = readShown(editor, content);
    if (isUnreadable.current) editor.setEditable(false, false);
    // This is what the document has now. Taken for an edit still to be saved, it
    // would hold back what others write.
    showDocument(editor, doc);
    setUnreadable(isUnreadable.current);
  };

  /**
   * The document here has edits that are not stored and never will be, while
   * what is stored may have some by others that are not on screen yet. Written
   * over what is stored, the screen would take those back. So the two are put
   * together first, and what that adds to what is stored is the new edit.
   */
  const saveAnew = (content: RichTextContent) => {
    writeBody(ydocRef.current, content);
    const together = new YDoc(ydocRef.current.getState(), node.id);
    const shown = together.getObject<RichTextContent>();
    const editor = editorRef.current;
    const restoreSelection = editor && keepSelection(editor, together);
    if (stored.current.state) together.applyUpdate(stored.current.state.state);
    for (const update of stored.current.updates)
      together.applyUpdate(update.data);
    const body = together.getObject<RichTextContent>();

    const ydoc = buildYDoc(
      node.id,
      stored.current.state,
      stored.current.updates
    );
    const change = writeBody(ydoc, body);
    ydocRef.current = ydoc;
    startsAnew.current = false;
    if (editor && !editor.isDestroyed && !isEqual(shown, body)) {
      showBody(editor, buildEditorContent(node.id, body));
      restoreSelection?.();
    }
    return change;
  };
  const saveAnewRef = useRef(saveAnew);
  saveAnewRef.current = saveAnew;

  const debouncedSave = useMemo(
    () =>
      debounce(
        (content: JSONContent) => {
          if (
            !editingAllowed.current ||
            isUnreadable.current ||
            undoneUpdates.current.size > 0 ||
            // The body on screen may be replaced. That would cut a word short.
            (startsAnew.current && editorRef.current?.view.composing)
          )
            return;
          try {
            const beforeContent = ydocRef.current.getObject<RichTextContent>();
            const beforeBlocks = beforeContent?.blocks;
            const indexMap = new Map<string, string>();
            if (beforeBlocks) {
              for (const [key, value] of Object.entries(beforeBlocks)) {
                indexMap.set(key, value.index);
              }
            }

            const afterBlocks = mapContentsToBlocks(
              node.id,
              content.content ?? [],
              indexMap
            );
            for (const id of Object.keys(afterBlocks)) shownIds.current.add(id);
            for (const [id, block] of Object.entries(beforeBlocks ?? {}))
              if (!shownIds.current.has(id)) afterBlocks[id] = block;

            const afterContent: RichTextContent = {
              type: 'rich_text',
              blocks: afterBlocks,
            };
            const change = startsAnew.current
              ? saveAnewRef.current(afterContent)
              : writeBody(ydocRef.current, afterContent);

            // A word that is being composed is saved once it is finished. Waiting
            // for it with the words before would never end while typing goes on.
            hasPendingChanges.current = !!editorRef.current?.view.composing;

            if (change) saveBody(workspace.userId, node.id, change);
            else {
              reportUnchangedBody(workspace.userId, node.id);
              setSettledCount((count) => count + 1);
            }
          } catch {
            // The edit stays on screen, and is part of the next one.
            reportInvalidBody(workspace.userId, node.id);
          }
        },
        500,
        // Someone who types without a pause would lose it all in a crash.
        { maxWait: 1200 }
      ),
    [node.id, workspace.userId]
  );

  const undoRedo = (step: 'undo' | 'redo') => {
    const editor = editorRef.current;
    if (!editor || isUnreadable.current) return;
    if (hasPendingChanges.current) {
      // The document takes edits a moment after they are made. Hand over the
      // last ones now, as a step of their own, to have them undone first.
      ydocRef.current.closeUndoStep();
      debouncedSave(editor.getJSON());
      debouncedSave.flush();
      // They cannot be saved yet. Going back would drop them.
      if (hasPendingChanges.current) return;
    }
    performUndoRedo(step, {
      editor,
      ydoc: ydocRef.current,
      nodeId: node.id,
      userId: workspace.userId,
      showBody,
    });
  };

  const editor = useEditor(
    {
      extensions: [
        IdExtension,
        BlockIndentExtension,
        TextAlignExtension,
        KeptAttrsExtension,
        PageClipboardExtension.configure({
          userId: workspace.userId,
          workspaceId: workspace.workspaceId,
          documentId: node.id,
          getNode: (id) => workspace.collections.nodes.get(id),
        }),
        ParserExtension,
        ForeignEditsExtension,
        Markdown,
        DocumentNode,
        PageNode,
        FolderNode,
        FileNode.configure({
          context: {
            userId: workspace.userId,
            accountId: workspace.accountId,
            workspaceId: workspace.workspaceId,
            documentId: node.id,
            rootId: node.rootId,
          },
        }),
        TextNode,
        ParagraphNode,
        HardBreakNode,
        Heading1Node,
        Heading2Node,
        Heading3Node,
        BlockquoteNode,
        BulletListNode,
        CodeBlockNode,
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
        ToggleNode,
        ColumnListNode,
        ColumnNode,
        ColumnResizeExtension,
        TrailingNode,
        LinkMark,
        BlockSelectionExtension,
        DeleteControlExtension,
        DropcursorExtension,
        DatabaseNode,
        EmbeddedDatabaseExtension,
        AutoJoiner,
        CommanderExtension.configure({
          commands: [
            createExternalReferenceCommand(setExternalReferenceRequest),
            createLinkedDatabaseCommand(setLinkedDatabaseEditor),
            ParagraphCommand,
            PageCommand,
            BlockquoteCommand,
            ContainerCommand,
            Heading1Command,
            Heading2Command,
            Heading3Command,
            BulletListCommand,
            CodeBlockCommand,
            OrderedListCommand,
            TableCommand,
            DatabaseInlineCommand,
            DatabaseCommand,
            DividerCommand,
            TodoCommand,
            ToggleCommand,
            ...ToggleHeadingCommands,
            TwoColumnsCommand,
            ThreeColumnsCommand,
            FileCommand,
            FolderCommand,
          ],
          context: {
            userId: workspace.userId,
            documentId: node.id,
            accountId: workspace.accountId,
            workspaceId: workspace.workspaceId,
            rootId: node.rootId,
          },
        }),
        AtMenuExtension.configure({
          context: {
            userId: workspace.userId,
            documentId: node.id,
            accountId: workspace.accountId,
            workspaceId: workspace.workspaceId,
            rootId: node.rootId,
          },
        }),
        BoldMark,
        ItalicMark,
        UnderlineMark,
        StrikethroughMark,
        CodeMark,
        ColorMark,
        HighlightMark,
      ],
      editorProps: {
        handleDOMEvents: {
          // Chosen in a menu of the browser. Its own undo would put the text
          // back as it was before, without what others have written since.
          beforeinput: (view, event) => {
            const step = {
              historyUndo: 'undo' as const,
              historyRedo: 'redo' as const,
            }[event.inputType];
            // A cell or a title in the page has an undo of its own.
            if (!step || event.target !== view.dom) return false;
            event.preventDefault();
            if (view.editable) undoRedo(step);
            return true;
          },
          compositionend: () => {
            const composingEditor = editorRef.current;
            // ProseMirror finishes its DOM reconciliation after the event.
            setTimeout(() => {
              const editor = editorRef.current;
              if (
                editor === composingEditor &&
                editor &&
                !editor.isDestroyed &&
                !editor.view.composing
              ) {
                if (!hasPendingChanges.current)
                  setSettledCount((count) => count + 1);
                else if (editingAllowed.current)
                  debouncedSave(editor.getJSON());
              }
            }, 0);
            return false;
          },
        },
        attributes: {
          class: sharedDocumentEditorClass,
          spellCheck: 'false',
        },
        handleKeyDown: (_, event) => {
          if (!editorRef.current || !editorRef.current.isEditable) {
            return false;
          }

          // Shift and Caps Lock make it a capital letter.
          const key = event.key.toLowerCase();
          if (
            key === 'z' &&
            (event.metaKey || event.ctrlKey) &&
            !event.shiftKey
          ) {
            event.preventDefault();
            undoRedo('undo');
            return true;
          }
          if (
            key === 'z' &&
            (event.metaKey || event.ctrlKey) &&
            event.shiftKey
          ) {
            event.preventDefault();
            undoRedo('redo');
            return true;
          }
          if (key === 'y' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            undoRedo('redo');
            return true;
          }
        },
      },
      // The body is read once the editor knows which blocks there are.
      onBeforeCreate: ({ editor }) => {
        editor.options.content = readShown(
          editor,
          buildEditorContent(
            node.id,
            ydocRef.current.getObject<RichTextContent>()
          )
        ).toJSON();
        if (isUnreadable.current) editor.options.editable = false;
      },
      editable: canEdit && !locked,
      shouldRerenderOnTransaction: false,
      // Only an empty body: with the caret in text the reader has not touched,
      // the next key would change it.
      autofocus: hasNoContent(ydocRef.current) && autoFocus,
      onUpdate: async ({ editor, transaction }) => {
        if (
          transaction.docChanged &&
          editingAllowed.current &&
          !isUnreadable.current &&
          // In a locked page the editor still adds an empty last line, say.
          (editor.isEditable || transaction.getMeta(BEGUN_EARLIER))
        ) {
          hasPendingChanges.current = true;
          if (transaction.getMeta(PASTE_FOLLOWS)) {
            // Saved now, the line and the paste would be undone separately.
            queueMicrotask(() => {
              if (!editor.isDestroyed) debouncedSave(editor.getJSON());
            });
            return;
          }
          if (
            transaction.getMeta(BLOCKS_REMOVED) ||
            transaction.getMeta(BLOCK_ALIGNED) ||
            transaction.getMeta(COLUMNS_RESIZED)
          ) {
            // Undo works on what was saved. Save this edit by itself, so that
            // one undo takes it back and nothing else.
            debouncedSave.flush();
            ydocRef.current.closeUndoStep();
            hasPendingChanges.current = true;
            debouncedSave(editor.getJSON());
            debouncedSave.flush();
            ydocRef.current.closeUndoStep();
            return;
          }
          if (!editor.view.composing) debouncedSave(editor.getJSON());
        }
      },
    },
    [node.id]
  );

  useEffect(() => {
    if (!editor) return;
    setUnreadable(isUnreadable.current);
    if (!isUnreadable.current) forgetUnreadableBody(node.id);
  }, [editor, node.id]);

  useEffect(() => {
    if (canEdit && locked) return;
    const editable = canEdit && !isUnreadable.current;
    if (editor && editor.isEditable !== editable) {
      editor.setEditable(editable, false);
      // Has the handles in the text look at it again.
      editor.view.dispatch(editor.state.tr);
    }
    if (!canEdit) {
      debouncedSave.cancel();
      if (hasPendingChanges.current) {
        toast.error('Editing access changed. Unsaved changes were not saved.');
        hasPendingChanges.current = false;
      }
    }
  }, [editor, canEdit, locked, unreadable, debouncedSave]);

  useEffect(() => {
    if (!editor?.isEditable || !canEdit || !locked) return;
    const stop = () => {
      const wasTyping = hasPendingChanges.current || editor.isFocused;
      if (hasPendingChanges.current) {
        debouncedSave(editor.getJSON());
        debouncedSave.flush();
      }
      editor.setEditable(false, false);
      // Has the menus and handles in the text look at it again.
      editor.view.dispatch(editor.state.tr);
      if (wasTyping)
        toast.info('This page was locked. What you typed before is kept.');
    };
    if (!editor.view.composing) {
      stop();
      return;
    }
    // Stopped in the middle, the text being composed would be cut short.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const composed = () => {
      // ProseMirror finishes its DOM reconciliation after the event.
      timer = setTimeout(stop, 0);
    };
    const { dom } = editor.view;
    dom.addEventListener('compositionend', composed, { once: true });
    return () => {
      clearTimeout(timer);
      dom.removeEventListener('compositionend', composed);
    };
  }, [editor, canEdit, locked, debouncedSave]);

  useEffect(() => {
    const beforeClosing = (event: BeforeUnloadEvent) => {
      if (!isWeb) {
        // An app has no such question. Prevented, its window would not close.
        debouncedSave.flush();
        return;
      }
      // What was handed over to be saved is looked after there.
      if (hasPendingChanges.current) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener('beforeunload', beforeClosing);
    return () => {
      window.removeEventListener('beforeunload', beforeClosing);
      if (editingAllowed.current) void debouncedSave.flush();
      debouncedSave.cancel();
    };
  }, [debouncedSave, isWeb]);

  useEffect(() => {
    if (!editor) return;
    return registerOpenBody(workspace.userId, node.id, {
      isWeb,
      readText: () => editor.getText(),
      saveScreen: () => {
        if (isUnreadable.current) return;
        dropUnsavedUpdates(workspace.userId, node.id);
        startsAnew.current = true;
        hasPendingChanges.current = true;
        debouncedSave(editor.getJSON());
        debouncedSave.flush();
      },
    });
  }, [editor, isWeb, debouncedSave, workspace.userId, node.id]);

  useEffect(() => {
    if (editor) window.colanode?.markRenderStage?.('editor-commit');
  }, [editor]);

  useEffect(() => {
    const subscription = window.eventBus?.subscribe((event) => {
      if (
        event.type !== 'document.updates.undone' ||
        event.userId !== workspace.userId ||
        event.documentId !== node.id
      )
        return;
      for (const id of event.updateIds) undoneUpdates.current.add(id);
      setUndoneCount((count) => count + 1);
    });
    return () => {
      if (subscription) window.eventBus.unsubscribe(subscription);
    };
  }, [workspace.userId, node.id]);

  useEffect(() => {
    if (!editor) {
      return;
    }

    if (undoneUpdates.current.size > 0) {
      // Until they have left the list, the body cannot be built without them.
      if (updates.some(({ id }) => undoneUpdates.current.has(id))) return;
      undoneUpdates.current.clear();
      // They build on what was taken out, so they cannot be saved as they are.
      if (
        !isUnreadable.current &&
        dropUnsavedUpdates(workspace.userId, node.id)
      )
        hasPendingChanges.current = true;
      if (hasPendingChanges.current && editingAllowed.current) {
        // Someone is typing. What is on screen is saved as one new edit.
        startsAnew.current = true;
        debouncedSave(editor.getJSON());
        return;
      }
      startsAnew.current = false;
      ydocRef.current = buildYDoc(node.id, state, updates);
      const selection = getRelativeSelection(editor);
      showBody(
        editor,
        buildEditorContent(
          node.id,
          ydocRef.current.getObject<RichTextContent>()
        )
      );
      if (selection != null) restoreRelativeSelection(editor, selection);
      return;
    }

    if (hasPendingChanges.current || editor.view.composing) {
      return;
    }

    const beforeContent = ydocRef.current.getObject<RichTextContent>();
    const restoreSelection = keepSelection(editor, ydocRef.current);

    if (state) ydocRef.current.applyUpdate(state.state);
    for (const update of updates) {
      ydocRef.current.applyUpdate(update.data);
    }

    const afterContent = ydocRef.current.getObject<RichTextContent>();

    if (isEqual(afterContent, beforeContent)) {
      return;
    }

    const editorContent = buildEditorContent(node.id, afterContent);

    showBody(editor, editorContent);
    restoreSelection();
  }, [
    state,
    updates,
    editor,
    undoneCount,
    settledCount,
    debouncedSave,
    node.id,
    workspace.userId,
  ]);

  // Keep editorRef updated so handleKeyDown can access the current editor
  editorRef.current = editor;

  return (
    <>
      {unreadable && <UnreadableBodyNotice documentId={node.id} />}
      {editor && canEdit && !locked && !unreadable && (
        <Fragment>
          <ToolbarMenu editor={editor} />
          <ActionMenu editor={editor} documentId={node.id} />
        </Fragment>
      )}
      <DocumentBlockMenu editor={editor} documentId={node.id}>
        <EditorContent editor={editor} />
      </DocumentBlockMenu>
      {editor && <ContainerIcons editor={editor} />}
      {externalReferenceRequest && (
        <ExternalReferenceDialog
          request={externalReferenceRequest}
          onClose={() => setExternalReferenceRequest(null)}
        />
      )}
      {linkedDatabaseEditor && (
        <LinkedDatabaseDialog
          editor={linkedDatabaseEditor}
          onClose={() => setLinkedDatabaseEditor(null)}
        />
      )}
    </>
  );
};
