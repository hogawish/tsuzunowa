import { Plus } from 'lucide-react';

import { FieldCreatePopover } from '@colanode/ui/components/databases/fields/field-create-popover';

/** Adds a field to the database. Drawn only for someone who may do that. */
export const FieldAddButton = () => (
  <FieldCreatePopover
    button={
      <button
        type="button"
        data-export-exclude
        className="flex h-8 w-fit cursor-pointer items-center gap-1 rounded-md p-1 text-sm text-muted-foreground hover:bg-accent"
      >
        <Plus aria-hidden className="size-4" />
        Add field
      </button>
    }
  />
);
