import { Check, ChevronDown, Copy, Shapes, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import {
  compareString,
  type DatabaseViewLayout,
  generateFractionalIndex,
  generateId,
  getDatabaseViewLayout,
  IdType,
} from '@colanode/core';
import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseViews } from '@colanode/ui/contexts/database-views';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  changeDatabaseViewType,
  databaseViewTypes,
} from '@colanode/ui/lib/database-view-types';
import { callerReportsUnsaved } from '@colanode/ui/lib/nodes';

interface ViewTabMenuProps {
  view: LocalDatabaseViewNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** What can be done with the view on show. */
export const ViewTabMenu = ({ view, open, onOpenChange }: ViewTabMenuProps) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const databaseViews = useDatabaseViews();
  const [openDelete, setOpenDelete] = useState(false);
  const deleteNode = useNodeDelete();
  const layout = getDatabaseViewLayout(view);

  const changeType = (type: DatabaseViewLayout) => {
    workspace.collections.nodes
      .update(view.id, { metadata: callerReportsUnsaved }, (draft) => {
        if (draft.type !== 'database_view') return;
        changeDatabaseViewType(draft, type, database.fields);
      })
      .isPersisted.promise.catch(() =>
        toast.error('Could not change the view type.')
      );
  };

  const duplicate = () => {
    const nodes = workspace.collections.nodes;
    const following = databaseViews.views
      .map(({ index }) => index)
      .filter((index) => compareString(index, view.index) > 0)
      .sort(compareString)[0];
    const copy: LocalDatabaseViewNode = {
      ...structuredClone(view),
      id: generateId(IdType.DatabaseView),
      name: `${view.name} (copy)`,
      // The copy is a tab of the database, also when the view belongs to a
      // block on a page.
      inline: undefined,
      index: generateFractionalIndex(view.index, following ?? null),
      createdAt: new Date().toISOString(),
      createdBy: workspace.userId,
      updatedAt: null,
      updatedBy: null,
      localRevision: '0',
      serverRevision: '0',
    };
    nodes
      .insert(copy, { metadata: callerReportsUnsaved })
      .isPersisted.promise.then(
        () => databaseViews.onActiveViewChange(copy.id),
        () => toast.error('Could not duplicate the view.')
      );
  };

  return (
    // Clicks in the menu and the dialog are not clicks on the tab around them.
    <span
      role="presentation"
      className="inline-flex"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
    >
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`Options of view ${view.name}`}
            title="View options"
            className="cursor-pointer rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ChevronDown className="size-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-52">
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Shapes className="mr-2 size-4" />
              Change view type
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {databaseViewTypes.map(({ name, icon: Icon, type }) => (
                <DropdownMenuItem key={type} onSelect={() => changeType(type)}>
                  <Icon className="size-4" />
                  {name}
                  {type === layout && (
                    <Check aria-label="Current" className="ml-auto size-4" />
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onSelect={duplicate}>
            <Copy className="size-4" />
            Duplicate view
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => deleteNode(view.id, () => setOpenDelete(true))}
          >
            <Trash2 className="size-4" />
            Delete view
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {openDelete && (
        <NodeDeleteDialog
          title="Delete this view?"
          description="This deletes this view and its settings. The database records are kept."
          id={view.id}
          open={openDelete}
          onOpenChange={setOpenDelete}
        />
      )}
    </span>
  );
};
