import { type Editor, Extension } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import {
  Fragment,
  type Node as ProseMirrorNode,
  type ResolvedPos,
  Slice,
} from '@tiptap/pm/model';
import {
  type EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  type Transaction,
} from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';

import { EditorNodeTypes, MAX_BLOCK_INDENT } from '@colanode/core';
import {
  aimedAt,
  isMoveOnlyDrag,
  showNotMoved,
} from '@colanode/ui/editor/drag-block';
import { findTargetRun } from '@colanode/ui/editor/extensions/toggle';
import {
  type BlockRun,
  canIndent,
  hasIndent,
  INDENTABLE_BLOCKS,
  isNestingContainer,
  nestedBlockEnd,
  nestedEndIndex,
  nodeIndent,
  rebaseIndent,
  rebaseSliceIndent,
  selectionIndent,
  settleIndents,
  shiftRun,
} from '@colanode/ui/lib/block-indent';

const pluginKey = new PluginKey('blockIndent');

/** Set on edits that already gave every block its level. */
const placed = (tr: Transaction) => tr.setMeta(pluginKey, true);

const findRun = (state: EditorState): BlockRun | null => {
  const { selection } = state;
  if (!(selection instanceof NodeSelection)) return findTargetRun(state);
  if (!selection.node.isBlock) return null;
  const { $from } = selection;
  const startIndex = $from.index();
  return { depth: $from.depth, startIndex, endIndex: startIndex + 1 };
};

const isInCode = ({ selection: { $from, $to } }: EditorState) =>
  $from.sameParent($to) && !!$from.parent.type.spec.code;

/** The caret's block, when it sits where blocks can be nested. */
const caretBlock = (state: EditorState) => {
  const { selection } = state;
  const { $from } = selection;
  if (!selection.empty || $from.depth < 1 || !$from.parent.isTextblock)
    return null;
  const depth = $from.depth - 1;
  const container = $from.node(depth);
  if (!isNestingContainer(container) || !canIndent($from.parent)) return null;
  const index = $from.index(depth);
  const level = nodeIndent($from.parent);
  const nextLevel =
    index + 1 < container.childCount
      ? nodeIndent(container.child(index + 1))
      : 0;
  return { $from, depth, container, index, level, nextLevel };
};

const outdentCaretBlock = (editor: Editor) => {
  const block = caretBlock(editor.state);
  if (!block || !block.level) return false;
  const { $from, depth, container, index } = block;
  editor.view.dispatch(
    placed(
      shiftRun(
        editor.state.tr,
        $from,
        {
          depth,
          startIndex: index,
          endIndex: nestedEndIndex(container, index),
        },
        -1
      )
    ).scrollIntoView()
  );
  return true;
};

/** True when no sibling at the same level follows the block's own children. */
const isLastSibling = (
  container: ProseMirrorNode,
  index: number,
  level: number
) => {
  const end = nestedEndIndex(container, index);
  return (
    end >= container.childCount || nodeIndent(container.child(end)) < level
  );
};

/**
 * Which level a moved block takes between its new neighbours. It stays beside
 * a neighbour above it that is at least as deep as it was, and otherwise lines
 * up with the block below, so it never cuts a paragraph off from its children.
 */
const levelAt = (
  $insert: ResolvedPos,
  level: number,
  sameContainer: boolean
) => {
  const container = $insert.parent;
  const index = $insert.index();
  const firstInside =
    container.type.name === EditorNodeTypes.Toggle ||
    container.type.name === EditorNodeTypes.ListItem ||
    container.type.name === EditorNodeTypes.TaskItem
      ? 1
      : 0;
  const below =
    index < container.childCount ? nodeIndent(container.child(index)) : 0;
  if (index <= firstInside) return 0;
  const above = nodeIndent(container.child(index - 1));
  return sameContainer && above >= level ? Math.max(level, below) : below;
};

/** The stock move, to a place that is known instead of under the pointer. */
const dropWhole = (view: EditorView, insertAt: number) => {
  const { state } = view;
  const { node } = state.selection as NodeSelection;
  const tr = state.tr.deleteSelection();
  const pos = tr.mapping.map(insertAt);
  const without = tr.doc;
  tr.replaceRangeWith(pos, pos, node);
  if (tr.doc.eq(without)) {
    showNotMoved();
    return;
  }
  if (tr.doc.resolve(pos).nodeAfter?.sameMarkup(node))
    tr.setSelection(NodeSelection.create(tr.doc, pos));
  view.focus();
  view.dispatch(tr.setMeta('uiEvent', 'drop'));
};

const dropBlock = (view: EditorView, event: DragEvent) => {
  const { state } = view;
  const { selection, doc } = state;
  if (!(selection instanceof NodeSelection)) return false;
  const aimed = aimedAt(view);
  // Moves that involve no nested block keep the stock behaviour.
  if (aimed === null && (!canIndent(selection.node) || !hasIndent(doc)))
    return false;
  if (aimed !== null && !canIndent(selection.node)) {
    dropWhole(view, aimed);
    return true;
  }

  const from = selection.from;
  const to = nestedBlockEnd(doc, from);
  const slice = doc.slice(from, to);
  const mouse = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!mouse) return true;
  const insertAt = aimed ?? dropPoint(doc, mouse.pos, slice) ?? mouse.pos;
  if (insertAt >= from && insertAt <= to) return true;

  const $insert = doc.resolve(insertAt);
  const index = $insert.index();
  if (
    $insert.parent.inlineContent ||
    !$insert.parent.canReplace(index, index, slice.content)
  ) {
    if (aimed !== null) showNotMoved();
    return true;
  }

  const content = rebaseIndent(
    slice.content,
    levelAt(
      $insert,
      nodeIndent(selection.node),
      $insert.sameParent(selection.$from)
    )
  );
  const tr = state.tr.insert(insertAt, content);
  tr.delete(tr.mapping.map(from), tr.mapping.map(to, -1));
  const moved = tr.mapping.map(insertAt, -1);
  tr.setSelection(NodeSelection.create(tr.doc, moved));
  view.focus();
  view.dispatch(placed(tr).setMeta('uiEvent', 'drop'));
  return true;
};

/** A copy must not take the ID of the block it was copied from. */
const withoutUsedIds = (slice: Slice, doc: ProseMirrorNode) => {
  const used = new Set<string>();
  doc.descendants((node) => {
    if (typeof node.attrs.id === 'string') used.add(node.attrs.id);
  });
  const clean = (content: Fragment): Fragment => {
    const nodes: ProseMirrorNode[] = [];
    content.forEach((node) => {
      if (node.isText || node.isLeaf) nodes.push(node);
      else
        nodes.push(
          node.type.create(
            used.has(node.attrs.id) ? { ...node.attrs, id: null } : node.attrs,
            clean(node.content),
            node.marks
          )
        );
    });
    return Fragment.from(nodes);
  };
  return new Slice(clean(slice.content), slice.openStart, slice.openEnd);
};

/**
 * Nest any block under the paragraph above it.
 *
 *  - Tab: nest the selected block(s), with their own children, one level down.
 *  - Shift+Tab: move them one level up.
 *  - Enter at a paragraph with children: continue as its first child.
 *  - Enter on an empty last child, Backspace at the start of it: one level up.
 *
 * Toggles, lists, tables and code blocks keep their own Tab behaviour; this
 * only acts where the block above is a paragraph.
 */
export const BlockIndentExtension = Extension.create({
  name: 'blockIndent',
  // Ahead of the toggle's keys: a nested block leaves its paragraph first.
  priority: 1500,

  addGlobalAttributes() {
    return [
      {
        types: INDENTABLE_BLOCKS,
        attributes: {
          indent: {
            default: 0,
            parseHTML: (element) =>
              Math.min(
                MAX_BLOCK_INDENT,
                Math.max(
                  0,
                  Number.parseInt(
                    element.getAttribute('data-block-indent') ?? '',
                    10
                  ) || 0
                )
              ),
            renderHTML: (attrs) =>
              attrs.indent ? { 'data-block-indent': attrs.indent } : {},
          },
        },
      },
    ];
  },

  addKeyboardShortcuts() {
    return {
      Tab: ({ editor }) => {
        const { state } = editor;
        const { $from } = state.selection;
        if (isInCode(state)) return false;
        const run = findRun(state);
        if (!run) return false;
        const container = $from.node(run.depth);
        if (!isNestingContainer(container)) return false;
        const first = container.child(run.startIndex);
        if (!canIndent(first)) return false;

        const level = nodeIndent(first);
        let above = run.startIndex - 1;
        while (above >= 0 && nodeIndent(container.child(above)) > level)
          above--;
        const parent = above >= 0 ? container.child(above) : null;
        const isSummary =
          container.type.name === EditorNodeTypes.Toggle && above === 0;
        if (
          !parent ||
          isSummary ||
          nodeIndent(parent) !== level ||
          parent.type.name !== EditorNodeTypes.Paragraph
        )
          // A nested block has nowhere deeper to go; do not type a tab in it.
          return level > 0 && parent?.type.name !== EditorNodeTypes.Toggle;

        editor.view.dispatch(
          placed(
            shiftRun(
              state.tr,
              $from,
              {
                ...run,
                endIndex: nestedEndIndex(
                  container,
                  run.startIndex,
                  run.endIndex
                ),
              },
              1
            )
          ).scrollIntoView()
        );
        return true;
      },

      'Shift-Tab': ({ editor }) => {
        const { state } = editor;
        const { $from } = state.selection;
        if (isInCode(state)) return false;
        const run = findRun(state);
        if (!run) return false;
        const container = $from.node(run.depth);
        const first = container.child(run.startIndex);
        if (!canIndent(first) || nodeIndent(first) === 0) return false;
        editor.view.dispatch(
          placed(
            shiftRun(
              state.tr,
              $from,
              {
                ...run,
                endIndex: nestedEndIndex(
                  container,
                  run.startIndex,
                  run.endIndex
                ),
              },
              -1
            )
          ).scrollIntoView()
        );
        return true;
      },

      Enter: ({ editor }) => {
        const block = caretBlock(editor.state);
        if (!block || block.$from.parent.type.spec.code) return false;
        const { $from, container, index, level, nextLevel } = block;
        const isEmpty = $from.parent.content.size === 0;

        if (nextLevel > level) {
          // Splitting in front of the text leaves an empty block above it, and
          // the text keeps its children. Otherwise the new block is a child.
          const deeper = isEmpty || $from.parentOffset > 0;
          return editor
            .chain()
            .splitBlock()
            .command(({ tr }) => {
              const $caret = tr.selection.$from;
              if (deeper)
                tr.setNodeAttribute($caret.before(), 'indent', level + 1);
              placed(tr);
              return true;
            })
            .run();
        }

        return (
          isEmpty &&
          level > 0 &&
          isLastSibling(container, index, level) &&
          outdentCaretBlock(editor)
        );
      },

      Backspace: ({ editor }) => {
        const block = caretBlock(editor.state);
        return (
          !!block &&
          block.$from.parentOffset === 0 &&
          block.level > 0 &&
          isLastSibling(block.container, block.index, block.level) &&
          outdentCaretBlock(editor)
        );
      },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: pluginKey,
        appendTransaction(transactions, before, state) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          const roots = transactions.map(
            (tr): Transaction => tr.getMeta('appendedTransaction') ?? tr
          );
          // Content that was stored, synced or restored is shown as it is.
          if (
            roots.some(
              (tr) =>
                tr.getMeta('preventUpdate') !== undefined ||
                isHistoryTransaction(tr)
            )
          )
            return null;
          if (!hasIndent(state.doc) && !hasIndent(before.doc)) return null;

          let addedAt: number | null = null;
          if (transactions.some((tr) => !tr.getMeta('appendedTransaction'))) {
            const { selection } = before;
            const pos =
              selection instanceof NodeSelection
                ? selection.from
                : selection.$from.depth > 0
                  ? selection.$from.before()
                  : null;
            if (pos !== null)
              addedAt = transactions.reduce(
                (at, tr) => tr.mapping.map(at, -1),
                pos
              );
          }
          const tr = state.tr;
          settleIndents(tr, before, {
            placed: roots.some((root) => root.getMeta(pluginKey)),
            addedAt,
          });
          return tr.docChanged ? tr : null;
        },
        props: {
          transformPasted(slice, view) {
            // The same hook runs while a block is dragged; dropping sets it.
            if (view.dragging) return slice;
            return rebaseSliceIndent(
              withoutUsedIds(slice, view.state.doc),
              selectionIndent(view.state)
            );
          },
          // Without an answer, the copy key of the platform decides.
          dragCopies: () => (isMoveOnlyDrag() ? false : undefined) as boolean,
          handleDrop: (view, event, _slice, moved) =>
            moved && dropBlock(view, event),
        },
      }),
    ];
  },
});
