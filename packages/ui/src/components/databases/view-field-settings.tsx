import { ArrowRightLeft, Eye, EyeOff, Trash2 } from 'lucide-react';
import { Fragment, useCallback, useState } from 'react';

import { getFieldKind, isConvertibleField } from '@colanode/core';
import { FieldAddButton } from '@colanode/ui/components/databases/fields/field-add-button';
import { FieldDeleteDialog } from '@colanode/ui/components/databases/fields/field-delete-dialog';
import { FieldIcon } from '@colanode/ui/components/databases/fields/field-icon';
import { FieldTypeDialog } from '@colanode/ui/components/databases/fields/field-type-dialog';
import { ViewFieldSortable } from '@colanode/ui/components/databases/view-field-sortable';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@colanode/ui/components/ui/tooltip';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMoveViewField } from '@colanode/ui/hooks/use-move-view-field';
import { cn } from '@colanode/ui/lib/utils';

interface MutationInput {
  id: string;
  display: boolean;
}

export const ViewFieldSettings = () => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const hasServer = useHasServer();
  const view = useDatabaseView();

  const { allFields } = view;
  const canMove =
    database.canEdit && !database.isLocked && allFields.length > 1;
  const moveField = useMoveViewField();
  const move = (
    fieldId: string,
    anchorId: string,
    side: 'before' | 'after'
  ) => {
    const others = allFields
      .map(({ field }) => field.id)
      .filter((id) => id !== fieldId);
    const place = others.indexOf(anchorId) + (side === 'after' ? 1 : 0);
    moveField(fieldId, others[place - 1] ?? 'name');
  };

  const [deleteFieldId, setDeleteFieldId] = useState<string | null>(null);
  const [typeFieldId, setTypeFieldId] = useState<string | null>(null);
  const typeField = database.fields.find(({ id }) => id === typeFieldId);

  const handleDisplayChange = useCallback(
    (input: MutationInput) => {
      workspace.collections.nodes.update(view.id, (draft) => {
        if (draft.type !== 'database_view') {
          return;
        }

        const draftField = draft.fields?.[input.id];
        if (draftField && draftField.display === input.display) {
          return;
        }

        if (draftField) {
          draftField.display = input.display;
          return;
        }

        draft.fields = {
          ...draft.fields,
          [input.id]: {
            id: input.id,
            display: input.display,
          },
        };
      });
    },
    [view.id]
  );

  return (
    <Fragment>
      <div className="flex flex-col gap-2 text-sm">
        <p className="my-1 font-semibold">Fields</p>
        {allFields.map(({ field, display: isDisplayed }) => {
          return (
            <ViewFieldSortable
              key={field.id}
              fieldId={field.id}
              canMove={canMove}
              onMove={move}
            >
              <div
                className={cn(
                  'flex flex-row items-center justify-between gap-2 p-0.5',
                  'cursor-pointer rounded-md hover:bg-accent'
                )}
              >
                <div className="flex flex-row items-center gap-2">
                  <FieldIcon type={getFieldKind(field)} className="size-4" />
                  <div>{field.name}</div>
                </div>
                <div className="flex flex-row items-center gap-2">
                  <Tooltip>
                    <TooltipTrigger>
                      <span
                        className={cn(
                          database.canEdit && !database.isLocked
                            ? 'cursor-pointer'
                            : 'opacity-50'
                        )}
                        onClick={() => {
                          if (!database.canEdit || database.isLocked) return;

                          handleDisplayChange({
                            id: field.id,
                            display: !isDisplayed,
                          });
                        }}
                      >
                        {isDisplayed ? (
                          <Eye className="size-4" />
                        ) : (
                          <EyeOff className="size-4" />
                        )}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent className="flex flex-row items-center gap-2">
                      {isDisplayed
                        ? 'Hide field from this view'
                        : 'Show field in this view'}
                    </TooltipContent>
                  </Tooltip>
                  {database.canEdit &&
                    !database.isLocked &&
                    hasServer &&
                    isConvertibleField(field) && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <ArrowRightLeft
                            className="size-4 cursor-pointer"
                            onClick={() => setTypeFieldId(field.id)}
                          />
                        </TooltipTrigger>
                        <TooltipContent className="flex flex-row items-center gap-2">
                          Change the type of this field
                        </TooltipContent>
                      </Tooltip>
                    )}
                  {database.canEdit && !database.isLocked && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Trash2
                          className={cn(
                            'size-4',
                            database.canEdit && !database.isLocked
                              ? 'cursor-pointer'
                              : 'opacity-50'
                          )}
                          onClick={() => {
                            setDeleteFieldId(field.id);
                          }}
                        />
                      </TooltipTrigger>
                      <TooltipContent className="flex flex-row items-center gap-2">
                        Delete field from database
                      </TooltipContent>
                    </Tooltip>
                  )}
                </div>
              </div>
            </ViewFieldSortable>
          );
        })}
        <FieldAddButton />
      </div>
      {typeField && (
        <FieldTypeDialog
          field={typeField}
          onClose={() => setTypeFieldId(null)}
        />
      )}
      {deleteFieldId && (
        <FieldDeleteDialog
          id={deleteFieldId}
          open={!!deleteFieldId}
          onOpenChange={(open) => {
            if (!open) {
              setDeleteFieldId(null);
            }
          }}
        />
      )}
    </Fragment>
  );
};
