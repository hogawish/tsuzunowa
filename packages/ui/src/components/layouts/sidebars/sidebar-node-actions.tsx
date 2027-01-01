// Modified: discoverable page actions and persistent sibling ordering in the sidebar.
import {
  Archive,
  ArrowDown,
  ArrowUp,
  EyeOff,
  FolderInput,
  GripVertical,
  Pencil,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { toast } from 'sonner';

import type { LocalNode } from '@colanode/client/types';
import { extractNodeRole, hasNodeRole } from '@colanode/core';
import {
  endSidebarDrag,
  SidebarDropMark,
  startSidebarDrag,
  useSidebarDrop,
  useSidebarMove,
} from '@colanode/ui/components/layouts/sidebars/sidebar-drag';
import { useSidebarSpace } from '@colanode/ui/components/layouts/sidebars/use-sidebar-space';
import { NodeArchiveDialog } from '@colanode/ui/components/nodes/node-archive-dialog';
import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import { NodeMoveDialog } from '@colanode/ui/components/nodes/node-move-dialog';
import { NodeMoveLabel } from '@colanode/ui/components/nodes/node-move-label';
import { PageUpdateDialog } from '@colanode/ui/components/pages/page-update-dialog';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@colanode/ui/components/ui/context-menu';
import { useSidebarVisibility } from '@colanode/ui/contexts/sidebar-visibility';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

/** The row of an item itself, before those of what is inside it. */
const ownRow = (element: Element) => element.querySelector('.sidebar-row');

export const SidebarNodeActions = ({
  node,
  siblings,
  children,
}: {
  node: LocalNode;
  siblings: readonly LocalNode[];
  children: ReactNode;
}) => {
  const workspace = useWorkspace();
  const visibility = useSidebarVisibility();
  const name = 'name' in node ? node.name : 'item';
  const { reorder } = useSidebarMove();
  const [rename, setRename] = useState(false);
  const [move, setMove] = useState(false);
  const [remove, setRemove] = useState(false);
  const deleteNode = useNodeDelete();
  const [archive, setArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const space = useSidebarSpace(node.rootId);
  const role = space
    ? extractNodeRole(space, workspace.userId, workspace.groupRoles)
    : null;
  const canReorder = !!role && hasNodeRole(role, 'admin');
  const canEdit = !!role && hasNodeRole(role, 'editor');
  // Without managing its Space, a page can still be referenced in another.
  const canDrag =
    canReorder || node.type === 'page' || node.type === 'database';
  const canDelete = !!role && hasNodeRole(role, 'admin');
  const locked = node.type === 'page' && !!node.locked && !node.publicationId;
  const index = siblings.findIndex((sibling) => sibling.id === node.id);

  const place = async (after: string | null) => {
    setBusy(true);
    try {
      await reorder(node, after);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Could not reorder this item.'
      );
    } finally {
      setBusy(false);
    }
  };

  const { over, handlers } = useSidebarDrop((event, dragged) => {
    const row = ownRow(event.currentTarget)?.getBoundingClientRect();
    // Below its own row are the rows inside it, which look for themselves.
    if (!row || event.clientY > row.bottom + 3 || dragged.id === node.id)
      return null;
    const part = (event.clientY - row.top) / row.height;
    const holds =
      (node.type === 'page' || node.type === 'folder') &&
      (dragged.type === 'page' ||
        dragged.type === 'database' ||
        dragged.type === 'folder');
    if (holds && part >= 0.25 && part <= 0.75)
      return { at: 'inside', parentId: node.id, after: 'last' };
    if (part < 0.5) {
      const others = siblings.filter(({ id }) => id !== dragged.id);
      const position = others.findIndex(({ id }) => id === node.id);
      return {
        at: 'before',
        parentId: node.parentId!,
        after: others[position - 1]?.id ?? null,
      };
    }
    return holds && event.currentTarget.querySelector('ul')
      ? { at: 'first', parentId: node.id, after: null }
      : { at: 'after', parentId: node.parentId!, after: node.id };
  });

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            // The handle shows on the row pointed at, and not on the rows
            // around it or inside it.
            className="sidebar-node relative min-w-0 py-px hover:[&:not(:has(.sidebar-node:hover))>button]:opacity-100"
            {...handlers}
            onDragStart={(event) => {
              // The row is a link, which browsers let people drag. The views
              // below a database are links too, and are not moved.
              const row = ownRow(event.currentTarget);
              if (canDrag && row && (event.target as Element).contains(row))
                startSidebarDrag(event, node);
            }}
            onDragEnd={endSidebarDrag}
          >
            <SidebarDropMark over={over} />
            {children}
            {canReorder && (
              <button
                type="button"
                title="Drag to move; right-click for actions"
                aria-label={`Move ${name || 'item'}`}
                className="absolute right-1 top-0.5 rounded bg-sidebar p-1 opacity-0 focus:opacity-100"
                draggable={!busy}
                onDragStart={(event) => {
                  startSidebarDrag(event, node);
                  event.dataTransfer.effectAllowed = 'move';
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
              >
                <GripVertical className="size-4" />
              </button>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem
            disabled={!canReorder || busy || index <= 0}
            onSelect={() => void place(siblings[index - 2]?.id ?? null)}
          >
            <ArrowUp className="size-4" />
            Move up
          </ContextMenuItem>
          <ContextMenuItem
            disabled={
              !canReorder || busy || index < 0 || index >= siblings.length - 1
            }
            onSelect={() => void place(siblings[index + 1]!.id)}
          >
            <ArrowDown className="size-4" />
            Move down
          </ContextMenuItem>
          {(node.type === 'folder' ||
            ((node.type === 'page' || node.type === 'database') &&
              !node.publicationId)) && (
            <ContextMenuItem
              disabled={!canReorder || busy}
              onSelect={() => setMove(true)}
            >
              <FolderInput className="size-4" />
              <NodeMoveLabel canMove={canReorder} />
            </ContextMenuItem>
          )}
          {visibility && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                disabled={busy}
                onSelect={() => void visibility.setHidden(node.id, true)}
              >
                <EyeOff className="size-4" />
                Hide from my sidebar
              </ContextMenuItem>
              {visibility.canArchive && (
                <ContextMenuItem
                  disabled={busy}
                  onSelect={() =>
                    visibility.archivesContents(node)
                      ? setArchive(true)
                      : void visibility.setArchived(node.id, true)
                  }
                >
                  <Archive className="size-4" />
                  Archive in this space
                </ContextMenuItem>
              )}
            </>
          )}
          {node.type === 'page' && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                disabled={!canEdit || locked}
                onSelect={() => setRename(true)}
              >
                <Pencil className="size-4" />
                {canEdit && locked
                  ? 'Rename page (unlock first)'
                  : 'Rename page'}
              </ContextMenuItem>
              <ContextMenuItem
                disabled={!canDelete || locked}
                onSelect={() => deleteNode(node.id, () => setRemove(true))}
              >
                <Trash2 className="size-4" />
                {canDelete && locked
                  ? 'Delete page (unlock first)'
                  : 'Delete page'}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {archive && (
        <NodeArchiveDialog node={node} onClose={() => setArchive(false)} />
      )}
      {move &&
        (node.type === 'page' ||
          node.type === 'database' ||
          node.type === 'folder') && (
          <NodeMoveDialog node={node} onClose={() => setMove(false)} />
        )}
      {node.type === 'page' && role && (
        <PageUpdateDialog
          page={node}
          role={role}
          open={rename}
          onOpenChange={setRename}
        />
      )}
      <NodeDeleteDialog
        id={node.id}
        title={`Delete ${name || 'this item'}?`}
        description="This item and its contents will no longer be accessible."
        open={remove}
        onOpenChange={setRemove}
      />
    </>
  );
};
