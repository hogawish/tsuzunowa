import { ArrowRightLeft, Sigma, Trash2 } from 'lucide-react';
import { Fragment, useState } from 'react';

import { FieldAttributes, isConvertibleField } from '@colanode/core';
import { FieldDeleteDialog } from '@colanode/ui/components/databases/fields/field-delete-dialog';
import { FieldIcon } from '@colanode/ui/components/databases/fields/field-icon';
import { FieldRenameInput } from '@colanode/ui/components/databases/fields/field-rename-input';
import { FieldTypeDialog } from '@colanode/ui/components/databases/fields/field-type-dialog';
import { RollupSettingsDialog } from '@colanode/ui/components/databases/fields/rollup-settings-dialog';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useDatabase } from '@colanode/ui/contexts/database';

interface RecordFieldProps {
  field: FieldAttributes;
}

export const RecordField = ({ field }: RecordFieldProps) => {
  const database = useDatabase();
  const [open, setOpen] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [showTypeDialog, setShowTypeDialog] = useState(false);
  const [showRollupSettings, setShowRollupSettings] = useState(false);

  return (
    <Fragment>
      <Popover modal={true} open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <div className="flex h-8 w-full cursor-pointer flex-row items-center gap-1 p-1 text-sm hover:bg-accent">
            <FieldIcon type={field.type} className="size-4" />
            <p>{field.name}</p>
          </div>
        </PopoverTrigger>
        <PopoverContent className="ml-1 flex w-72 flex-col gap-1 p-2 text-sm">
          <FieldRenameInput field={field} />
          <Separator />
          {database.canEdit &&
            !database.isLocked &&
            isConvertibleField(field) && (
              <div
                className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent"
                onClick={() => {
                  setOpen(false);
                  setShowTypeDialog(true);
                }}
              >
                <ArrowRightLeft className="size-4" />
                <span>Change type</span>
              </div>
            )}
          {field.type === 'rollup' && (
            <div
              className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent"
              onClick={() => {
                setShowRollupSettings(true);
              }}
            >
              <Sigma className="size-4" />
              <span>Rollup settings</span>
            </div>
          )}
          {database.canEdit && !database.isLocked && (
            <div
              className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent"
              onClick={() => {
                setShowDeleteDialog(true);
              }}
            >
              <Trash2 className="size-4" />
              <span>Delete field</span>
            </div>
          )}
        </PopoverContent>
      </Popover>
      {showTypeDialog && (
        <FieldTypeDialog
          field={field}
          onClose={() => setShowTypeDialog(false)}
        />
      )}
      {showRollupSettings && field.type === 'rollup' && (
        <RollupSettingsDialog
          field={field}
          onOpenChange={setShowRollupSettings}
        />
      )}
      {showDeleteDialog && (
        <FieldDeleteDialog
          id={field.id}
          open={showDeleteDialog}
          onOpenChange={setShowDeleteDialog}
        />
      )}
    </Fragment>
  );
};
