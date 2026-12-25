import { useState } from 'react';

import { AvatarPicker } from '@colanode/ui/components/avatars/avatar-picker';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';

interface AvatarPopoverProps {
  /** The icon that is set now, which can then be removed. */
  avatar: string | null | undefined;
  /** Called with null when the icon is removed. */
  onPick: (avatar: string | null) => void;
  children: React.ReactNode;
}

export const AvatarPopover = ({
  avatar,
  onPick,
  children,
}: AvatarPopoverProps) => {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        className="w-max max-h-(--radix-popover-content-available-height) overflow-y-auto p-0"
        onWheel={(e) => e.stopPropagation()}
      >
        <AvatarPicker
          onPick={onPick}
          onRemove={
            avatar
              ? () => {
                  onPick(null);
                  setOpen(false);
                }
              : undefined
          }
        />
      </PopoverContent>
    </Popover>
  );
};
