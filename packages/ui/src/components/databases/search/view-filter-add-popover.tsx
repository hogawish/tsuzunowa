import { ListChecks, Type } from 'lucide-react';
import { useRef, useState } from 'react';

import { getFieldKind, SpecialId } from '@colanode/core';
import { FieldIcon } from '@colanode/ui/components/databases/fields/field-icon';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@colanode/ui/components/ui/command';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useChosenRows } from '@colanode/ui/hooks/use-chosen-rows';

interface ViewFilterAddPopoverProps {
  children: React.ReactNode;
}

export const ViewFilterAddPopover = ({
  children,
}: ViewFilterAddPopoverProps) => {
  const database = useDatabase();
  const view = useDatabaseView();

  const { canEdit: canChooseRows } = useChosenRows();
  // A view that already has chosen rows shows them beside its filters.
  const offerChosenRows = canChooseRows && !view.chosenRows;
  const openingChosenRows = useRef(false);

  const [open, setOpen] = useState(false);
  const fieldsWithoutFilters = database.fields.filter(
    (field) =>
      !view.filters.some(
        (filter) => filter.type === 'field' && filter.fieldId === field.id
      )
  );

  const isFilteredByName = view.filters.some(
    (filter) => filter.type === 'field' && filter.fieldId === SpecialId.Name
  );

  if (
    fieldsWithoutFilters.length === 0 &&
    isFilteredByName &&
    !offerChosenRows
  ) {
    return null;
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        className="w-96 p-1"
        onCloseAutoFocus={(event) => {
          // Returning the focus to this button would close the editor that
          // has just been opened in its place.
          if (openingChosenRows.current) event.preventDefault();
          openingChosenRows.current = false;
        }}
      >
        <Command className="min-h-min">
          <CommandInput placeholder="Search fields..." className="h-9" />
          <CommandEmpty>No field found.</CommandEmpty>
          <CommandList>
            <CommandGroup className="h-min">
              {!isFilteredByName && (
                <CommandItem
                  key={SpecialId.Name}
                  onSelect={() => {
                    view.initFieldFilter(SpecialId.Name);
                    setOpen(false);
                  }}
                >
                  <div className="flex w-full flex-row items-center gap-2">
                    <Type className="size-4" />
                    <p>{database.nameField?.name ?? 'Name'}</p>
                  </div>
                </CommandItem>
              )}
              {fieldsWithoutFilters.map((field) => (
                <CommandItem
                  key={field.id}
                  onSelect={() => {
                    view.initFieldFilter(field.id);
                    setOpen(false);
                  }}
                >
                  <div className="flex w-full flex-row items-center gap-2">
                    <FieldIcon type={getFieldKind(field)} className="size-4" />
                    <p>{field.name}</p>
                  </div>
                </CommandItem>
              ))}
            </CommandGroup>
            {offerChosenRows && (
              <CommandGroup className="h-min border-t">
                <CommandItem
                  value="Chosen rows"
                  onSelect={() => {
                    openingChosenRows.current = true;
                    setOpen(false);
                    view.setChosenRowsOpened?.(true);
                  }}
                >
                  <div className="flex w-full flex-row items-center gap-2">
                    <ListChecks className="size-4" />
                    <p>Chosen rows</p>
                    <p className="text-xs text-muted-foreground">
                      Pick rows one by one
                    </p>
                  </div>
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
};
