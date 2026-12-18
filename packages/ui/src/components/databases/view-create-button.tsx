import { Plus } from 'lucide-react';
import { Fragment, useState } from 'react';

import { ViewCreateDialog } from '@colanode/ui/components/databases/view-create-dialog';

export const ViewCreateButton = () => {
  const [open, setOpen] = useState(false);

  return (
    <Fragment>
      <button
        type="button"
        aria-label="Create view"
        title="Create view"
        className="mb-1 cursor-pointer text-muted-foreground hover:text-foreground"
        onClick={() => setOpen(true)}
      >
        <Plus className="size-4" />
      </button>
      <ViewCreateDialog open={open} onOpenChange={setOpen} />
    </Fragment>
  );
};
