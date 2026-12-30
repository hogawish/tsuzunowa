import { Info, Plus } from 'lucide-react';
import { Fragment, useState } from 'react';

import { hasWorkspaceRole } from '@colanode/core';
import { SpaceCreateDialog } from '@colanode/ui/components/spaces/space-create-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const SpaceCreateButton = ({
  allowed,
  denied,
}: {
  allowed: boolean;
  /** The server said no, rather than not having answered. */
  denied: boolean;
}) => {
  const workspace = useWorkspace();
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
      {!allowed && denied && (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6 text-muted-foreground"
              aria-label="Who can create spaces"
            >
              <Info />
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-64 text-sm">
            {hasWorkspaceRole(workspace.role, 'admin')
              ? 'This server limits who can create spaces. Ask the people who run it if you need a new one.'
              : 'You cannot create spaces in this workspace. Ask a workspace owner or admin if you need a new one.'}
          </PopoverContent>
        </Popover>
      )}
      {open && <SpaceCreateDialog open={open} onOpenChange={setOpen} />}
    </Fragment>
  );
};
