import { Extension } from '@tiptap/core';
import {
  DOMParser as ProseMirrorDOMParser,
  type Attrs,
  type Node as ProseMirrorNode,
  type ParseRule,
  type Slice,
} from '@tiptap/pm/model';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { toast } from 'sonner';

import { findNodePosById, KEPT_ATTRS } from '@colanode/client/lib';
import type { NodeDuplicateReport } from '@colanode/client/mutations';
import type { LocalNode } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import { blockHandleOwners } from '@colanode/ui/editor/menus/block-handle-owners';
import { describeCopies, requestCopy } from '@colanode/ui/lib/duplicate-node';
import { readKeptAttrs } from '@colanode/ui/lib/kept-attrs';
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

type PastedNode = {
  type: 'page' | 'database';
  sourceId: string;
  originalParentId?: string;
  name: string;
  /** The id of the block that is pasted. */
  id: string;
  attrs: Attrs;
  /** What the block becomes once the database is known to have moved here. */
  movedAttrs?: Attrs;
  action: 'copy' | 'move' | 'link';
};

// A second paste waits for the first, so leaning on the keys or pasting in
// two editors at once does not pile up copies.
let pasting = false;
let selectedEditor: EditorView | undefined;

const isPageOrDatabase = (node: ProseMirrorNode) =>
  ['page', 'database'].includes(node.type.name) &&
  typeof node.attrs.id === 'string';

/** The page or database a block shows. */
const shownId = (node: ProseMirrorNode): string =>
  node.attrs.sourceDatabaseId || node.attrs.id;

/** The block a database lives in, in the page that is its parent. */
const ownBlock = (databaseId: string, inline: boolean) => ({
  id: databaseId,
  inline,
  sourceDatabaseId: null,
  sourceViewId: null,
});

/** A block that shows a database without being its place. */
const linkedView = (databaseId: string, viewId: string | null) => ({
  id: generateId(IdType.Block),
  inline: true,
  sourceDatabaseId: databaseId,
  sourceViewId: viewId,
});

/**
 * Pasting a page block makes a page: a copy of the one that was copied, or the
 * same one when it was cut. A database is never copied with its rows: pasting
 * it adds a linked view of the same database, and one that was cut moves. The
 * blocks around them are pasted as they always were, and other apps receive
 * the name and a link.
 *
 * These blocks are only read from the clipboard when they were put there by
 * this person in this workspace. Anywhere else they are the link they contain.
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
      pasted: Map<Element, PastedNode>;
    } | null = null;
    let repeating = false;

    const readKept = (element: Element) =>
      schema.nodes.page?.spec.attrs?.[KEPT_ATTRS] && {
        [KEPT_ATTRS]: readKeptAttrs(element),
      };

    const acceptPage = (
      element: HTMLElement,
      view: EditorView
    ): Attrs | false => {
      if (!accepted) return false;
      const known = accepted.pasted.get(element);
      if (known) return known.type === 'page' && known.attrs;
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
      const id = action === 'copy' ? generateId(IdType.Page) : node.id;
      const kept = readKept(element);
      accepted.pasted.set(element, {
        type: 'page',
        sourceId: node.id,
        originalParentId: node.originalParentId,
        name: node.name,
        id,
        attrs: { id, ...kept },
        action,
      });
      return { id, ...kept };
    };

    const acceptDatabase = (
      element: HTMLElement,
      view: EditorView
    ): Attrs | false => {
      if (!accepted) return false;
      const known = accepted.pasted.get(element);
      if (known) return known.type === 'database' && known.attrs;
      const node = accepted.clipboard.nodes.find(
        ({ id, type }) =>
          type === 'database' && id === element.getAttribute('id')
      );
      if (!node?.database) return false;

      const { id: databaseId, viewId, inline, cutFrom } = node.database;
      const present =
        findNodePosById(view.state.doc, node.id) != null ||
        [...accepted.pasted.values()].some(({ id }) => id === node.id);
      const returns = accepted.clipboard.action === 'cut' && !present;
      const isView = databaseId !== node.id;
      // A database that has not loaded can only be known to be where it was.
      const parentId = getNode(databaseId)?.parentId;
      const isHome =
        parentId === documentId ||
        (cutFrom === documentId && (!parentId || !!node.linked));
      const attrs =
        returns && !isView && isHome
          ? { ...ownBlock(databaseId, inline), ...readKept(element) }
          : {
              ...linkedView(databaseId, viewId),
              ...(returns && { ...readKept(element) }),
              ...(returns && isView && { id: node.id }),
            };
      const moves = returns && !isView && !isHome && !node.linked;
      accepted.pasted.set(element, {
        type: 'database',
        sourceId: databaseId,
        originalParentId: node.originalParentId,
        name: node.name,
        id: attrs.id,
        attrs,
        movedAttrs: moves ? ownBlock(databaseId, inline) : undefined,
        action: moves ? 'move' : 'link',
      });
      return attrs;
    };

    const copyNodes = (
      view: EditorView,
      event: ClipboardEvent,
      cut: boolean
    ): boolean => {
      if (!event.clipboardData || (cut && !view.editable)) return false;
      const slice = view.state.selection.content();
      const nodes: NodeClipboard['nodes'] = [];
      slice.content.descendants((block) => {
        if (!isPageOrDatabase(block)) return;
        const type = block.type.name as 'page' | 'database';
        const { id, inline, sourceViewId } = block.attrs;
        const shown = getNode(shownId(block));
        const node =
          shown?.type === 'page' || shown?.type === 'database' ? shown : null;
        nodes.push({
          id,
          type,
          name: node?.name ?? '',
          originalParentId: cut ? node?.parentId : undefined,
          linked:
            shownId(block) !== id || (!!node && node.parentId !== documentId),
          database:
            type === 'database'
              ? {
                  id: shownId(block),
                  viewId: sourceViewId ?? null,
                  inline: !!inline,
                  cutFrom: cut ? documentId : undefined,
                }
              : undefined,
        });
      });
      if (nodes.length === 0) return false;

      const links = new Map(
        nodes.map(({ id, name, database }) => [
          id,
          { id: database?.id ?? id, name },
        ])
      );
      const { dom } = view.serializeForClipboard(slice);
      for (const element of Array.from(dom.querySelectorAll('page[id]'))) {
        const link = links.get(element.getAttribute('id')!);
        if (link) element.append(nodeAnchor(workspaceId, link.id, link.name));
      }
      const text = slice.content.textBetween(
        0,
        slice.content.size,
        '\n\n',
        (leaf) => {
          const link = isPageOrDatabase(leaf) && links.get(leaf.attrs.id);
          if (link) return nodeText(workspaceId, link.id, link.name);
          return leaf.type.name === 'hardBreak'
            ? '\n'
            : (leaf.type.spec.leafText?.(leaf) ?? '');
        }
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
      const nodes = clipboard?.nodes.filter(({ type }) => type !== 'record');
      if (!clipboard || !nodes?.length || !view.editable) return false;
      if (
        clipboard.userId !== userId ||
        clipboard.workspaceId !== workspaceId
      ) {
        toast.info(
          'Pages and databases from another workspace or account cannot be pasted here. A link was pasted.'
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
      if (nodes.length > MAX_PASTED_NODES) {
        toast.error(
          `Up to ${MAX_PASTED_NODES} pages and databases can be pasted at a time. Nothing was pasted.`
        );
        return refuse();
      }

      const current = { clipboard, pasted: new Map<Element, PastedNode>() };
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
      change: 'remove' | Attrs
    ) => {
      if (view.isDestroyed || !view.editable) return;
      const pos = findNodePosById(view.state.doc, id);
      const node = pos == null ? null : view.state.doc.nodeAt(pos);
      if (pos == null || !node || !isPageOrDatabase(node)) return;
      view.dispatch(
        (change === 'remove'
          ? view.state.tr.delete(pos, pos + node.nodeSize)
          : view.state.tr.setNodeMarkup(pos, null, { ...node.attrs, ...change })
        ).setMeta('addToHistory', false)
      );
    };

    const finishPaste = async (view: EditorView, nodes: PastedNode[]) => {
      const copies = nodes.filter(({ action }) => action === 'copy');
      const moves = nodes.filter(({ action }) => action === 'move');
      if (copies.length + moves.length === 0) return;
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
        for (const moved of moves) {
          if (
            view.isDestroyed ||
            !view.editable ||
            findNodePosById(view.state.doc, moved.id) == null
          )
            continue;
          await finishMove(view, moved);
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

    const finishMove = async (view: EditorView, moved: PastedNode) => {
      const isDatabase = moved.type === 'database';
      const node = getNode(moved.sourceId);
      if (
        node?.type !== moved.type ||
        (node.type !== 'page' && node.type !== 'database')
      ) {
        if (isDatabase)
          toast.warning(
            'The database was not moved, so a linked view of it was pasted.',
            { description: 'It has not loaded yet.' }
          );
        return;
      }
      if (node.parentId === documentId) return;
      if (!moved.originalParentId || node.parentId !== moved.originalParentId) {
        toast.warning(
          `The original location changed. A ${isDatabase ? 'linked view' : 'link'} was pasted instead.`
        );
        return;
      }
      try {
        await moveNode(userId, node, documentId);
        // Not before: undo could bring back a block that claims the database.
        if (
          moved.movedAttrs &&
          !view.isDestroyed &&
          findNodePosById(view.state.doc, node.id) == null
        )
          changeBlock(view, moved.id, moved.movedAttrs);
      } catch (error) {
        // Nothing is lost: the item is where it was and the block shows it.
        toast.warning(
          isDatabase
            ? 'The database was not moved, so a linked view of it was pasted.'
            : 'The page was not moved, so a link to it was pasted.',
          {
            description: error instanceof Error ? error.message : undefined,
            duration: 15_000,
          }
        );
      }
    };

    const pageRule: ParseRule = {
      tag: 'page[id]',
      node: 'page',
      getAttrs: (element) => acceptPage(element, editor.view),
    };
    // Both kinds of block are written with the same tag.
    const databaseRule: ParseRule = {
      tag: 'page[id]',
      node: 'database',
      getAttrs: (element) => acceptDatabase(element, editor.view),
    };

    return [
      new Plugin({
        props: {
          clipboardParser: new ProseMirrorDOMParser(schema, [
            pageRule,
            ...(schema.nodes.database ? [databaseRule] : []),
            ...ProseMirrorDOMParser.fromSchema(schema).rules,
          ]),
          handleDOMEvents: {
            keydown: (_, event) => {
              repeating = event.repeat;
              return false;
            },
            copy: (view, event) => copyNodes(view, event, false),
            cut: (view, event) => copyNodes(view, event, true),
            paste: beginPaste,
          },
          handlePaste: (view, _event, slice) => {
            const { selection } = view.state;
            if (
              !accepted?.pasted.size ||
              !(selection instanceof NodeSelection) ||
              !isPageOrDatabase(selection.node) ||
              !isClosed(slice)
            )
              return false;
            // Copying a block leaves it selected. Pasting then adds the copy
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
            isPageOrDatabase(view.state.selection.node);
          const keydown = (event: KeyboardEvent) => {
            repeating = event.repeat;
          };
          const copy = (event: ClipboardEvent) => {
            if (fromHandle(event)) copyNodes(view, event, false);
          };
          const cut = (event: ClipboardEvent) => {
            if (fromHandle(event)) copyNodes(view, event, true);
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
