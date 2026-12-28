// Modified in the Tsuzunowa fork.
import { useFloating, shift, offset, FloatingPortal } from '@floating-ui/react';
import { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection } from '@tiptap/pm/state';
import { Editor } from '@tiptap/react';
import { Copy, GripVertical, Link2, Plus } from 'lucide-react';
import { useState, useEffect, useRef } from 'react';

import { EditorNodeTypes } from '@colanode/core';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { copyBlock } from '@colanode/ui/editor/copy-block';
import { editorViewport, startBlockDrag } from '@colanode/ui/editor/drag-block';
import { columnsKey } from '@colanode/ui/editor/extensions/columns';
import { BlockFormatControls } from '@colanode/ui/editor/menus/block-format-controls';
import { blockHandleOwners } from '@colanode/ui/editor/menus/block-handle-owners';
import { MergeColumnsItem } from '@colanode/ui/editor/menus/merge-columns-item';
import {
  removeBlock,
  RemoveBlockItem,
} from '@colanode/ui/editor/menus/remove-block-item';
import { useCopyBlockLink } from '@colanode/ui/hooks/use-copy-block-link';
import {
  containerEdge,
  findBlockBeside,
  FIRST_LINE_HOLDERS,
  handleFrame,
  type HandleTarget,
  isContainer,
  isInBlockHandleCorridor,
} from '@colanode/ui/lib/block-handle';
import { nestedBlockEnd, nodeIndent } from '@colanode/ui/lib/block-indent';
import {
  displacesReference,
  keepsReferences,
  showReferencesKept,
} from '@colanode/ui/lib/block-selection';

interface ActionMenuProps {
  editor: Editor | null;
  documentId: string;
}

const LEFT_MARGIN = 45;

const TEXT_FIELDS = 'input, textarea, [contenteditable="true"]';

// Blocks that are handled as one unit (the handle never goes inside them).
const ATOMIC_UNITS = ['table', 'blockquote'];
// The space around the blocks of a column layout or a container.
const LAYOUT_SPACE =
  '[data-column-grid], [data-type="column"], [data-type="container"]';

/**
 * Pick the block the handle belongs to: the innermost block under the mouse
 * that is a sensible unit to move (list item, toggle, child of a toggle...),
 * instead of always the outermost one.
 */
const findHandleTarget = (
  doc: ProseMirrorNode,
  coords: { pos: number; inside: number }
): HandleTarget | null => {
  // A block without text under the mouse (page, database, file, divider...)
  if (coords.inside >= 0) {
    const inside = doc.nodeAt(coords.inside);
    if (inside && inside.isBlock && inside.isAtom) {
      return {
        node: inside,
        pos: coords.inside,
        depth: doc.resolve(coords.inside).depth + 1,
      };
    }
  }

  const $pos = doc.resolve(coords.pos);

  // Inside a table or a quote: the whole table / quote is the unit.
  for (let depth = 1; depth <= $pos.depth; depth++) {
    const node = $pos.node(depth);
    if (ATOMIC_UNITS.includes(node.type.name) && !isContainer(node)) {
      return {
        node,
        pos: $pos.before(depth),
        depth,
      };
    }
  }

  for (let depth = $pos.depth; depth >= 1; depth--) {
    const node = $pos.node(depth);
    const parent = $pos.node(depth - 1);

    if (!node.isBlock) {
      continue;
    }
    // Between the blocks of a container: the closest one is looked up instead.
    if (isContainer(node)) return null;

    if (
      node.isTextblock &&
      FIRST_LINE_HOLDERS.includes(parent.type.name) &&
      $pos.index(depth - 1) === 0
    ) {
      continue;
    }

    return { node, pos: $pos.before(depth), depth };
  }

  return null;
};

type MenuState = {
  show: boolean;
  pmNode?: ProseMirrorNode;
  domNode?: HTMLElement;
  pos?: number;
  rect?: DOMRect;
};

export const ActionMenu = ({ editor, documentId }: ActionMenuProps) => {
  const copyBlockLink = useCopyBlockLink(documentId);
  const [menuOpen, setMenuOpen] = useState(false);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const dragging = useRef(false);
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);
  const view = useRef(editor!.view!);
  const [menuState, setMenuState] = useState<MenuState>({
    show: false,
  });
  const hovered = useRef<MenuState>({ show: false });
  const updateMenuState = (next: MenuState) => {
    const current = hovered.current;
    // Most movements of the mouse change nothing; do not render for them.
    if (
      current.show === next.show &&
      current.pmNode === next.pmNode &&
      current.domNode === next.domNode &&
      current.pos === next.pos &&
      current.rect?.x === next.rect?.x &&
      current.rect?.y === next.rect?.y &&
      current.rect?.height === next.rect?.height
    )
      return;
    hovered.current = next;
    setMenuState(next);
  };

  const { refs, floatingStyles } = useFloating({
    placement: 'left',
    middleware: [offset(-10), shift()],
  });

  useEffect(() => {
    if (menuState.rect) {
      refs.setPositionReference({
        getBoundingClientRect: () => menuState.rect!,
        contextElement: menuState.domNode!,
      });
    }
  }, [menuState.rect, menuState.domNode]);

  useEffect(() => {
    if (editor == null) {
      return;
    }
    const editorDom = editor.view.dom;
    const hide = () => updateMenuState({ show: false });

    /**
     * In the editor, on the handle, or in the empty space around the editor.
     * Whatever is drawn over that space (a sidebar, a modal, a menu) does not
     * contain the editor.
     */
    const isAround = (target: EventTarget | null) =>
      target instanceof Node &&
      (editorDom.contains(target) ||
        target.contains(editorDom) ||
        !!refs.floating.current?.contains(target));

    /** The block whose handle belongs at this point, if any. */
    const findTarget = (event: MouseEvent): HandleTarget | null => {
      const { target, clientX: x, clientY: y } = event;
      if (!(target instanceof Node)) return null;
      const bounds = editorDom.getBoundingClientRect();
      if (
        x <= bounds.left - LEFT_MARGIN ||
        x >= bounds.right ||
        y <= bounds.top ||
        y >= bounds.bottom
      )
        return null;

      const inside = editorDom.contains(target);
      const beside = () => findBlockBeside(view.current, { x, y });
      const inSpace =
        !inside ||
        target === editorDom ||
        (target instanceof Element && target.matches(LAYOUT_SPACE));
      if (inSpace) {
        const found = beside();
        if (found) return found;
      }
      const coords = view.current.posAtCoords({
        left: Math.max(x, bounds.left + 1),
        top: y,
      });
      return (
        (coords && findHandleTarget(view.current.state.doc, coords)) ?? beside()
      );
    };

    const handleMouseMove = (event: MouseEvent) => {
      // With a button down, text is being selected or something is dragged.
      if (menuOpen || event.buttons) return;
      if (!isAround(event.target)) {
        hide();
        return;
      }
      const current = hovered.current;
      if (current.show && current.domNode?.isConnected) {
        const { left, top, height } = current.domNode.getBoundingClientRect();
        if (
          isInBlockHandleCorridor(
            { x: event.clientX, y: event.clientY },
            {
              left,
              top,
              // The handle of a container must not hold on beside its blocks.
              height:
                current.pmNode && isContainer(current.pmNode)
                  ? containerEdge(view.current, current.pos!)
                  : height,
            },
            refs.floating.current?.getBoundingClientRect()
          )
        )
          return;
      }
      // The handle would cover the boundary between two columns.
      if (columnsKey.getState(view.current.state)?.edge) {
        hide();
        return;
      }

      const target = findTarget(event);
      const nodeDOM = target && view.current.nodeDOM(target.pos);
      const domNode =
        nodeDOM instanceof HTMLElement ? nodeDOM : nodeDOM?.parentElement;
      if (!target || !domNode) {
        hide();
        return;
      }

      const nodeRect = domNode.getBoundingClientRect();
      const parent = view.current.state.doc.resolve(target.pos).parent;
      // Top-level blocks keep the handle at the editor's left edge, and blocks
      // of a column right beside them, so that it hardly covers the column on
      // the left. Nested blocks (list items, children of a toggle, ...) leave
      // room for their marker. Around a container it stays outside the border.
      const frame = handleFrame(view.current, target.pos);
      const x = frame
        ? frame.left - 10
        : nodeIndent(target.node)
          ? nodeRect.x - 34
          : target.depth <= 1
            ? editorDom.getBoundingClientRect().x - 10
            : parent.type.name === EditorNodeTypes.Column
              ? nodeRect.x - 10
              : nodeRect.x - 34;
      // The handle of a container is level with the strip above its first block,
      // and so above the handle of that block instead of in the same place.
      const edge = isContainer(target.node)
        ? Math.min(containerEdge(view.current, target.pos), 32)
        : null;

      updateMenuState({
        show: true,
        pmNode: target.node,
        domNode,
        pos: target.pos,
        rect: DOMRect.fromRect({
          x,
          y: nodeRect.y,
          width: 0,
          height: edge ?? Math.min(nodeRect.height, 32),
        }),
      });
    };

    const handleScroll = (event: Event) => {
      // Only what moves the blocks. The page also scrolls during a drag, and
      // taking the handle away then would lose the end of it.
      const { target } = event;
      if (endDrag.current || !(target instanceof Node)) return;
      if (target.contains(editorDom) || editorDom.contains(target)) hide();
    };

    // The handles are outside the editor, so listen around it as well.
    const root = editorDom.ownerDocument;
    root.addEventListener('mousemove', handleMouseMove);
    root.addEventListener('scroll', handleScroll, true);

    return () => {
      root.removeEventListener('mousemove', handleMouseMove);
      root.removeEventListener('scroll', handleScroll, true);
    };
  }, [editor, menuOpen]);

  // The selected block takes the next key, so the editor has to have focus.
  const closeMenu = () => {
    setMenuOpen(false);
    view.current.focus();
    // A click on blank space closes the menu and then takes the focus away.
    setTimeout(() => {
      if (document.activeElement === document.body && !view.current.isDestroyed)
        view.current.focus();
    });
  };

  const validTarget = () =>
    editor?.isEditable &&
    menuState.pos !== undefined &&
    menuState.pos < editor.state.doc.content.size &&
    (editor.state.doc.nodeAt(menuState.pos) === menuState.pmNode ||
      (!!menuState.pmNode?.attrs.id &&
        editor.state.doc.nodeAt(menuState.pos)?.attrs.id ===
          menuState.pmNode.attrs.id));
  if (editor == null || editor.isDestroyed || (!menuState.show && !menuOpen)) {
    return null;
  }

  // Modal dialogs block pointer/focus access to portals outside their DOM tree.
  const portalContainer =
    editor.view.dom.closest<HTMLElement>('[role="dialog"]') ?? undefined;

  return (
    <FloatingPortal root={portalContainer}>
      <div
        ref={refs.setFloating}
        style={{ ...floatingStyles, zIndex: 50 }}
        className="flex items-center text-muted-foreground p-1 mr-2"
        onWheel={(event) => {
          // The handle appears under a mouse resting in the margin, and it is
          // drawn outside the page, which would not scroll from here.
          if (menuOpen || event.ctrlKey) return;
          const line = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
          editorViewport(view.current)?.scrollBy(
            event.deltaX * line,
            event.deltaY * line
          );
        }}
      >
        <Plus
          className="size-4 cursor-pointer hover:text-foreground"
          onClick={() => {
            if (
              !validTarget() ||
              menuState.pos === undefined ||
              !menuState.domNode
            ) {
              return;
            }

            // Insert a sibling of the same kind in front of the block: a new
            // list item for list items, a paragraph for everything else.
            const typeName = menuState.pmNode?.type.name;
            const content =
              typeName === 'listItem' || typeName === 'taskItem'
                ? { type: typeName, content: [{ type: 'paragraph' }] }
                : { type: 'paragraph' };

            editor
              .chain()
              .insertContentAt(menuState.pos, content)
              .focus()
              .run();
          }}
        />
        <Popover
          open={menuOpen}
          onOpenChange={(open) => {
            // A selection transaction may assign missing IDs. Read the live
            // node afterwards rather than the immutable hover snapshot.
            if (open && !validTarget()) return;
            if (open && menuState.pos !== undefined) {
              view.current.dispatch(
                view.current.state.tr.setSelection(
                  NodeSelection.create(view.current.state.doc, menuState.pos)
                )
              );
            }
            if (open) {
              const node =
                menuState.pos === undefined
                  ? null
                  : editor.state.doc.nodeAt(menuState.pos);
              setSelectedBlockId(
                typeof node?.attrs.id === 'string' ? node.attrs.id : null
              );
            }
            if (open) setMenuOpen(true);
            else closeMenu();
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              ref={(button) => {
                if (button) blockHandleOwners.set(button, view.current.dom);
              }}
              aria-label="Block actions"
              title="Click for block actions; drag to move"
              className="rounded-sm hover:bg-accent focus-visible:outline-2"
              draggable={true}
              onPointerDown={() => {
                dragging.current = false;
              }}
              onKeyDown={() => {
                dragging.current = false;
              }}
              onClick={(event) => {
                if (dragging.current) event.preventDefault();
              }}
              onDragStart={(event) => {
                if (
                  !validTarget() ||
                  menuState.pos === undefined ||
                  !menuState.domNode
                ) {
                  event.preventDefault();
                  return;
                }

                const { doc } = view.current.state;
                if (
                  keepsReferences(editor) &&
                  displacesReference(
                    doc,
                    menuState.pos,
                    nestedBlockEnd(doc, menuState.pos)
                  )
                ) {
                  event.preventDefault();
                  showReferencesKept();
                  return;
                }

                dragging.current = true;
                setMenuOpen(false);

                endDrag.current?.();
                endDrag.current = startBlockDrag(
                  view.current,
                  event.dataTransfer,
                  menuState.pos,
                  {
                    image: menuState.domNode,
                    onEnd: () => {
                      endDrag.current = null;
                      // The block is somewhere else now.
                      updateMenuState({ show: false });
                    },
                  }
                );
              }}
            >
              <GripVertical className="size-4 cursor-pointer hover:text-foreground" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            ref={(menu) => {
              if (menu) blockHandleOwners.set(menu, view.current.dom);
            }}
            container={portalContainer}
            className="w-56 max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-1"
            side="right"
            align="start"
            role="menu"
            aria-label="Block actions"
            onCloseAutoFocus={(event) => event.preventDefault()}
            onKeyDown={(event) => {
              // The menu has the focus, but the block still looks selected.
              if (
                (event.key !== 'Delete' && event.key !== 'Backspace') ||
                event.nativeEvent.isComposing ||
                (event.target instanceof Element &&
                  event.target.closest(TEXT_FIELDS))
              )
                return;
              event.preventDefault();
              if (!event.repeat && removeBlock(editor, selectedBlockId))
                closeMenu();
            }}
          >
            <BlockFormatControls
              editor={editor}
              blockId={selectedBlockId}
              onApplied={closeMenu}
            />
            <MergeColumnsItem
              editor={editor}
              blockId={selectedBlockId}
              onDone={closeMenu}
            />
            <button
              type="button"
              role="menuitem"
              disabled={!selectedBlockId}
              className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent focus:bg-accent disabled:opacity-50"
              onClick={() => {
                void copyBlock(editor, selectedBlockId);
                closeMenu();
              }}
            >
              <Copy className="size-4" />
              Copy block
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!selectedBlockId}
              className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent focus:bg-accent disabled:opacity-50"
              onClick={() => {
                void copyBlockLink(selectedBlockId);
                closeMenu();
              }}
            >
              <Link2 className="size-4" />
              Copy link to block
            </button>
            <RemoveBlockItem
              editor={editor}
              blockId={selectedBlockId}
              onDone={closeMenu}
            />
          </PopoverContent>
        </Popover>
      </div>
    </FloatingPortal>
  );
};
