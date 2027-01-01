import { Lock, LockOpen, Trash2 } from 'lucide-react';
import { Fragment, type ReactNode, useState } from 'react';

import { ViewAvatarInput } from '@colanode/ui/components/databases/view-avatar-input';
import { ViewRenameInput } from '@colanode/ui/components/databases/view-rename-input';
import { ViewSettingsButton } from '@colanode/ui/components/databases/view-settings-button';
import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  ROWS_PER_PAGE_OPTIONS,
  isRowCount,
  isRowsPerPage,
  useDefaultRowsPerPage,
} from '@colanode/ui/hooks/use-rows-per-page';
import { cn } from '@colanode/ui/lib/utils';

interface ViewSettingsProps {
  children?: ReactNode;
  className?: string;
}

export const ViewSettings = ({ children, className }: ViewSettingsProps) => {
  const database = useDatabase();
  const view = useDatabaseView();
  const workspace = useWorkspace();
  const defaultRowsPerPage = useDefaultRowsPerPage();
  const rowCount = isRowCount(view.rowsPerPage) ? view.rowsPerPage : null;
  const [open, setOpen] = useState(false);
  const [openDelete, setOpenDelete] = useState(false);
  const deleteNode = useNodeDelete();
  const readOnly = !database.canEdit || database.isLocked;

  return (
    <Fragment>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger aria-label="View settings" title="View settings">
          <ViewSettingsButton />
        </PopoverTrigger>
        <PopoverContent
          className={cn('mr-4 flex w-90 flex-col gap-1.5 p-2', className)}
        >
          <div className="flex flex-row items-center gap-2">
            <ViewAvatarInput
              id={view.id}
              name={view.name}
              avatar={view.avatar}
              layout={view.layout}
              readOnly={readOnly}
            />
            <ViewRenameInput
              id={view.id}
              name={view.name}
              readOnly={readOnly}
            />
          </div>
          {children && (
            <>
              <Separator />
              {children}
            </>
          )}
          {database.canEdit && (
            <>
              <Separator />
              <div className="flex flex-col gap-2 text-sm">
                <p className="my-1 font-semibold">Settings</p>
                <label className="flex flex-col gap-1">
                  {view.layout === 'calendar'
                    ? 'Undated records read at a time'
                    : 'Rows read at a time'}
                  <select
                    className="rounded-md border bg-background p-1"
                    value={rowCount ?? ''}
                    disabled={readOnly}
                    onChange={(event) => {
                      const value = event.target.value;
                      const count = value === '' ? null : Number(value);
                      if (count !== null && !isRowCount(count)) return;
                      workspace.collections.nodes.update(view.id, (draft) => {
                        if (draft.type !== 'database_view') return;
                        draft.rowsPerPage = count;
                      });
                    }}
                  >
                    <option value="">
                      {`My default (${defaultRowsPerPage})`}
                    </option>
                    {rowCount !== null && !isRowsPerPage(rowCount) && (
                      <option value={rowCount}>{rowCount}</option>
                    )}
                    {ROWS_PER_PAGE_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="flex cursor-pointer items-center gap-1 rounded-md p-0.5 text-left hover:bg-accent"
                  onClick={database.toggleLock}
                >
                  {database.isLocked ? (
                    <LockOpen className="size-4" />
                  ) : (
                    <Lock className="size-4" />
                  )}
                  {database.isLocked ? 'Unlock database' : 'Lock database'}
                </button>
                {!database.isLocked && (
                  <button
                    type="button"
                    className="flex cursor-pointer items-center gap-1 rounded-md p-0.5 text-left hover:bg-accent"
                    onClick={() => {
                      deleteNode(view.id, () => setOpenDelete(true));
                      setOpen(false);
                    }}
                  >
                    <Trash2 className="size-4" />
                    Delete view
                  </button>
                )}
              </div>
            </>
          )}
        </PopoverContent>
      </Popover>
      {openDelete && (
        <NodeDeleteDialog
          title="Delete this view?"
          description="This deletes this view and its settings. The database records are kept."
          id={view.id}
          open={openDelete}
          onOpenChange={setOpenDelete}
        />
      )}
    </Fragment>
  );
};
