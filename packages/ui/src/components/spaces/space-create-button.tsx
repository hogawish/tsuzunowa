import { Plus } from 'lucide-react';
import { Fragment, useState } from 'react';

import { SpaceCreateDialog } from '@colanode/ui/components/spaces/space-create-dialog';
import { Button } from '@colanode/ui/components/ui/button';

export const SpaceCreateButton = ({ allowed }: { allowed: boolean }) => {
  const [open, setOpen] = useState(false);

  return (
    <Fragment>
      {allowed && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6"
          aria-label="New Space"
          onClick={() => setOpen(true)}
        >
          <Plus />
        </Button>
      )}
      {open && <SpaceCreateDialog open={open} onOpenChange={setOpen} />}
    </Fragment>
  );
};
