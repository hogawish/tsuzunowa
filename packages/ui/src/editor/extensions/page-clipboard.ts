import { Extension } from '@tiptap/core';
import {
  DOMParser as ProseMirrorDOMParser,
  type Node as ProseMirrorNode,
  type ParseRule,
  type Slice,
} from '@tiptap/pm/model';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { toast } from 'sonner';

import { findNodePosById } from '@colanode/client/lib';
import type { NodeDuplicateReport } from '@colanode/client/mutations';
import type { LocalNode } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import { blockHandleOwners } from '@colanode/ui/editor/menus/block-handle-owners';
import { describeCopies, requestCopy } from '@colanode/ui/lib/duplicate-node';
import { moveNode } from '@colanode/ui/lib/move-node';
import {
  hasSelectedText,
  isTextTarget,
  MAX_PASTED_NODES,
  nodeAnchor,
  nodeText,
  type NodeClipboard,
  readNodeClipboard,
  writeNodeClipboard,
} from '@colanode/ui/lib/node-clipboard';

export type PageClipboardOptions = {
  userId: string;
  workspaceId: string;
  documentId: string;
  getNode: (id: string) => LocalNode | undefined;
};

type PastedPage = {
  sourceId: string;
  originalParentId?: string;
  name: string;
  /** The id of the block that is pasted. */
  id: string;
  action: 'copy' | 'move' | 'link';
};

// A second paste waits for the first, so leaning on the keys or pasting in
// two editors at once does not pile up copies.
let pasting = false;
let selectedEditor: EditorView | undefined;

const isPage = (node: ProseMirrorNode) =>
  node.type.name === 'page' && typeof node.attrs.id === 'string';

/**
 * Pasting a page block makes a page: a copy of the one that was copied, or the
 * same one when it was cut. The blocks around it are pasted as they always
 * were, and other apps receive the name and a link.
 *
 * A page block is only read from the clipboard when it was put there by this
 * person in this workspace. Anywhere else it is the link it contains.
 */
export const PageClipboardExtension = Extension.create<PageClipboardOptions>({
  name: 'pageClipboard',
  priority: 1000,

  addProseMirrorPlugins() {
    const { userId, workspaceId, documentId, getNode } = this.options;
    const { editor } = this;
    const { schema } = editor;

    // Set while one paste is being read, and empty at any other time.
    let accepted: {
      clipboard: NodeClipboard;
      pasted: Map<Element, PastedPage>;
    } | null = null;
    let repeating = false;

    const acceptPage = (
      element: HTMLElement,
      view: EditorView
    ): { id: string } | false => {
      if (!accepted) return false;
      const known = accepted.pasted.get(element);
      if (known) return { id: known.id };
      const node = accepted.clipboard.nodes.find(
        ({ id, type }) => type === 'page' && id === element.getAttribute('id')
      );
      if (!node) return false;

      const present =
        findNodePosById(view.state.doc, node.id) != null ||
        [...accepted.pasted.values()].some(({ id }) => id === node.id);
      // One page can show another only once, because the block carries its id.
      if (node.linked && present) return false;
      const action = node.linked
        ? 'link'
        : accepted.clipboard.action === 'cut' && !present
          ? 'move'
          : 'copy';
      const page: PastedPage = {
        sourceId: node.id,
        originalParentId: node.originalParentId,
        name: node.name,
        id: action === 'copy' ? generateId(IdType.Page) : node.id,
        action,
      };
      accepted.pasted.set(element, page);
      return { id: page.id };
    };

    const copyPages = (
      view: EditorView,
      event: ClipboardEvent,
      cut: boolean
    ): boolean => {
      if (!event.clipboardData || (cut && !view.editable)) return false;
      const slice = view.state.selection.content();
      const nodes: NodeClipboard['nodes'] = [];
      slice.content.descendants((block) => {
        if (!isPage(block)) return;
        const id = block.attrs.id as string;
        const node = getNode(id);
        nodes.push({
          id,
          type: 'page',
          name: node?.type === 'page' ? node.name : '',
          originalParentId:
            cut && node?.type === 'page' ? node.parentId : undefined,
          linked: node?.type === 'page' && node.parentId !== documentId,
        });
      });
      if (nodes.length === 0) return false;

      const names = new Map(nodes.map((node) => [node.id, node.name]));
      const { dom } = view.serializeForClipboard(slice);
      for (const element of Array.from(dom.querySelectorAll('page[id]'))) {
        const id = element.getAttribute('id')!;
        if (names.has(id))
          element.append(nodeAnchor(workspaceId, id, names.get(id)!));
      }
      const text = slice.content.textBetween(
        0,
        slice.content.size,
        '\n\n',
        (leaf) =>
          isPage(leaf)
            ? nodeText(workspaceId, leaf.attrs.id, names.get(leaf.attrs.id)!)
            : leaf.type.name === 'hardBreak'
              ? '\n'
              : (leaf.type.spec.leafText?.(leaf) ?? '')
      );
      writeNodeClipboard(
        event.clipboardData,
        { userId, workspaceId, action: cut ? 'cut' : 'copy', nodes },
        dom.innerHTML,
        text
      );
      event.preventDefault();
      if (cut)
        view.dispatch(
          view.state.tr
            .deleteSelection()
            .scrollIntoView()
            .setMeta('uiEvent', 'cut')
        );
      return true;
    };

    /** Whether the paste is dealt with here and goes no further. */
    const beginPaste = (view: EditorView, event: ClipboardEvent): boolean => {
      accepted = null;
      const clipboard = readNodeClipboard(event.clipboardData);
      const pages = clipboard?.nodes.filter(({ type }) => type === 'page');
      if (!clipboard || !pages?.length || !view.editable) return false;
      if (
        clipboard.userId !== userId ||
        clipboard.workspaceId !== workspaceId
      ) {
        toast.info(
          'Pages from another workspace or account cannot be duplicated here. A link was pasted.'
        );
        return false;
      }
      const refuse = () => {
        event.preventDefault();
        return true;
      };
      if (repeating) return refuse();
      if (pasting) {
        toast.info('The last paste is still being duplicated.');
        return refuse();
      }
      if (pages.length > MAX_PASTED_NODES) {
        toast.error(
          `Up to ${MAX_PASTED_NODES} pages can be pasted at a time. Nothing was pasted.`
        );
        return refuse();
      }

      const current = { clipboard, pasted: new Map<Element, PastedPage>() };
      accepted = current;
      // The paste itself runs to its end before this does.
      queueMicrotask(() => {
        if (accepted === current) accepted = null;
        // A code block, for one, takes the text and not the page.
        const pasted = [...current.pasted.values()].filter(
          ({ id }) => findNodePosById(view.state.doc, id) != null
        );
        if (pasted.length > 0) void finishPaste(view, pasted);
      });
      return false;
    };

    const changeBlock = (
      view: EditorView,
      id: string,
      change: 'remove' | { id: string }
    ) => {
      if (view.isDestroyed || !view.editable) return;
      const pos = findNodePosById(view.state.doc, id);
      const node = pos == null ? null : view.state.doc.nodeAt(pos);
      if (pos == null || !node || !isPage(node)) return;
      view.dispatch(
        (change === 'remove'
          ? view.state.tr.delete(pos, pos + node.nodeSize)
          : view.state.tr.setNodeAttribute(pos, 'id', change.id)
        ).setMeta('addToHistory', false)
      );
    };

    const finishPaste = async (view: EditorView, pages: PastedPage[]) => {
      const copies = pages.filter(({ action }) => action === 'copy');
      const moves = pages.filter(({ action }) => action === 'move');
      pasting = true;
      const toastId = copies.length > 0 ? toast.loading('Duplicating…') : null;
      const reports: NodeDuplicateReport[] = [];
      const failures: string[] = [];
      try {
        for (const page of copies) {
          try {
            const report = await requestCopy({
              userId,
              nodeId: page.sourceId,
              duplicateId: page.id,
              parentId: documentId,
            });
            reports.push(report);
            if (report.nodeId !== page.id)
              changeBlock(view, page.id, { id: report.nodeId });
          } catch (error) {
            changeBlock(view, page.id, 'remove');
            failures.push(
              `${page.name || 'Untitled'}: ${error instanceof Error ? error.message : 'Could not duplicate.'}`
            );
          }
        }
        for (const page of moves) {
          if (
            view.isDestroyed ||
            !view.editable ||
            findNodePosById(view.state.doc, page.id) == null
          )
            continue;
          await finishMove(page);
        }
      } finally {
        pasting = false;
      }

      if (toastId === null) return;
      const notes = [...failures, ...describeCopies(reports)];
      const options = {
        id: toastId,
        description: notes.length > 0 ? notes.join(' ') : undefined,
        duration: notes.length > 0 ? 15_000 : undefined,
      };
      if (reports.length === 0) toast.error('Could not duplicate', options);
      else if (failures.length > 0)
        toast.warning(
          `Duplicated ${reports.length} of ${copies.length} pages`,
          options
        );
      else if (reports.some((report) => report.missingFiles.length > 0))
        toast.warning('Duplicated', options);
      else toast.success('Duplicated', options);
    };

    const finishMove = async (page: PastedPage) => {
      const node = getNode(page.sourceId);
      if (node?.type !== 'page' || node.parentId === documentId) return;
      if (!page.originalParentId || node.parentId !== page.originalParentId) {
        toast.warning(
          'The original location changed. A link was pasted instead.'
        );
        return;
      }
      try {
        await moveNode(userId, node.id, node.parentId, documentId);
      } catch (error) {
        // Nothing is lost: the page is where it was and the block opens it.
        toast.warning('The page was not moved, so a link to it was pasted.', {
          description: error instanceof Error ? error.message : undefined,
          duration: 15_000,
        });
      }
    };

    const pageRule: ParseRule = {
      tag: 'page[id]',
      node: 'page',
      getAttrs: (element) => acceptPage(element, editor.view),
    };

    return [
      new Plugin({
        props: {
          clipboardParser: new ProseMirrorDOMParser(schema, [
            pageRule,
            ...ProseMirrorDOMParser.fromSchema(schema).rules,
          ]),
          handleDOMEvents: {
            keydown: (_, event) => {
              repeating = event.repeat;
              return false;
            },
            copy: (view, event) => copyPages(view, event, false),
            cut: (view, event) => copyPages(view, event, true),
            paste: beginPaste,
          },
          handlePaste: (view, _event, slice) => {
            const { selection } = view.state;
            if (
              !accepted?.pasted.size ||
              !(selection instanceof NodeSelection) ||
              !isPage(selection.node) ||
              !isClosed(slice)
            )
              return false;
            // Copying a page leaves it selected. Pasting then adds the copy
            // after it instead of putting it in its place.
            const tr = view.state.tr.insert(selection.to, slice.content);
            const last = selection.to + slice.content.size;
            const added = slice.content.lastChild;
            if (added && NodeSelection.isSelectable(added))
              tr.setSelection(
                NodeSelection.create(tr.doc, last - added.nodeSize)
              );
            view.dispatch(
              tr
                .scrollIntoView()
                .setMeta('paste', true)
                .setMeta('uiEvent', 'paste')
            );
            return true;
          },
        },
        view: (view) => {
          // The handle beside a block selects it but keeps the focus, so the
          // keys arrive outside the editor.
          const ownsTarget = (target: Element) => {
            const dialogs = document.querySelectorAll('[role="dialog"]');
            const modal = dialogs[dialogs.length - 1];
            if (modal && !modal.contains(view.dom)) return false;
            if (target === document.body) return true;
            const handle = target.closest('[aria-label="Block actions"]');
            return !!handle && blockHandleOwners.get(handle) === view.dom;
          };
          const fromHandle = (event: Event) =>
            selectedEditor === view &&
            !event.defaultPrevented &&
            event.target instanceof Element &&
            !view.dom.contains(event.target) &&
            !isTextTarget(event.target) &&
            !hasSelectedText() &&
            ownsTarget(event.target) &&
            view.state.selection instanceof NodeSelection &&
            isPage(view.state.selection.node);
          const keydown = (event: KeyboardEvent) => {
            repeating = event.repeat;
          };
          const copy = (event: ClipboardEvent) => {
            if (fromHandle(event)) copyPages(view, event, false);
          };
          const cut = (event: ClipboardEvent) => {
            if (fromHandle(event)) copyPages(view, event, true);
          };
          const paste = (event: ClipboardEvent) => {
            if (!fromHandle(event) || beginPaste(view, event) || !accepted)
              return;
            event.preventDefault();
            view.pasteHTML(event.clipboardData!.getData('text/html'), event);
          };
          document.addEventListener('keydown', keydown, true);
          document.addEventListener('copy', copy);
          document.addEventListener('cut', cut);
          document.addEventListener('paste', paste);
          return {
            update: (current, previous) => {
              if (current.state.selection === previous.selection) return;
              selectedEditor = current;
            },
            destroy: () => {
              if (selectedEditor === view) selectedEditor = undefined;
              document.removeEventListener('keydown', keydown, true);
              document.removeEventListener('copy', copy);
              document.removeEventListener('cut', cut);
              document.removeEventListener('paste', paste);
            },
          };
        },
      }),
    ];
  },
});

const isClosed = (slice: Slice) =>
  slice.openStart === 0 && slice.openEnd === 0 && slice.content.size > 0;
