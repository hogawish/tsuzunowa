import { ArrowRightLeft, Trash2 } from 'lucide-react';
import { Fragment, useState } from 'react';

import {
  FieldAttributes,
  getFieldKind,
  isConvertibleField,
  isFormula,
} from '@colanode/core';
import { CalculationDialog } from '@colanode/ui/components/databases/fields/calculation-dialog';
import { FieldDeleteDialog } from '@colanode/ui/components/databases/fields/field-delete-dialog';
import { FieldIcon } from '@colanode/ui/components/databases/fields/field-icon';
import { FieldRenameInput } from '@colanode/ui/components/databases/fields/field-rename-input';
import { FieldTypeDialog } from '@colanode/ui/components/databases/fields/field-type-dialog';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useHasServer } from '@colanode/ui/contexts/server';

interface RecordFieldProps {
  field: FieldAttributes;
}

export const RecordField = ({ field }: RecordFieldProps) => {
  const database = useDatabase();
  const hasServer = useHasServer();
  const [open, setOpen] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [showTypeDialog, setShowTypeDialog] = useState(false);
  const [showCalculation, setShowCalculation] = useState(false);

  if (database.shared) {
    return (
      <div className="flex h-8 items-center gap-1 p-1 text-sm">
        <FieldIcon type={getFieldKind(field)} className="size-4" />
        <p>{field.name}</p>
      </div>
    );
  }

  return (
    <Fragment>
      <Popover modal={true} open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <div className="flex h-8 w-full cursor-pointer flex-row items-center gap-1 p-1 text-sm hover:bg-accent">
            <FieldIcon type={getFieldKind(field)} className="size-4" />
            <p>{field.name}</p>
          </div>
        </PopoverTrigger>
        <PopoverContent className="ml-1 flex w-72 flex-col gap-1 p-2 text-sm">
          <FieldRenameInput field={field} />
          <Separator />
          {database.canEdit &&
            !database.isLocked &&
            hasServer &&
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
                setShowCalculation(true);
              }}
            >
              <FieldIcon type={getFieldKind(field)} className="size-4" />
              <span>{isFormula(field) ? 'Formula' : 'Rollup settings'}</span>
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
      {showCalculation && field.type === 'rollup' && (
        <CalculationDialog field={field} onOpenChange={setShowCalculation} />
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
