import type { Editor } from '@tiptap/core';
import { useState, type CSSProperties } from 'react';

import { readContainerEmoji, readContainerImage } from '@colanode/core';
import { AvatarPicker } from '@colanode/ui/components/avatars/avatar-picker';
import { useContainerIconImage } from '@colanode/ui/components/documents/container-icons';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';

const IconImage = ({ id }: { id: string }) => (
  <span
    role="img"
    aria-label="Image"
    className="block size-5 rounded-sm bg-muted bg-cover bg-center"
    style={
      { backgroundImage: useContainerIconImage(id) } satisfies CSSProperties
    }
  />
);

/** Picks an emoji or an uploaded image, as for the icon of a page. */
export const ContainerIconControl = ({
  editor,
  icon,
  onPick,
}: {
  editor: Editor;
  icon: unknown;
  /** Called with null when the icon is removed. */
  onPick: (icon: string | null) => void;
}) => {
  const [open, setOpen] = useState(false);
  const emoji = readContainerEmoji(icon);
  const image = readContainerImage(icon);
  const pick = (value: string | null) => {
    setOpen(false);
    onPick(value);
  };

  return (
    <div className="flex items-center justify-between text-xs font-medium">
      Container icon
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label="Container icon"
            className="flex h-7 min-w-7 items-center justify-center rounded border bg-popover px-1 text-sm hover:bg-accent"
          >
            {image ? <IconImage id={image} /> : (emoji ?? 'None')}
          </button>
        </PopoverTrigger>
        <PopoverContent
          // A dialog takes the pointer and the focus from what is outside it.
          container={
            editor.view.dom.closest<HTMLElement>('[role="dialog"]') ?? undefined
          }
          className="w-max max-h-(--radix-popover-content-available-height) overflow-y-auto p-0"
          onWheel={(event) => event.stopPropagation()}
          // Backspace in the block menu deletes the block.
          onKeyDown={(event) => event.stopPropagation()}
        >
          <AvatarPicker
            withIcons={false}
            onPick={(avatar, codePoints) =>
              pick(
                codePoints
                  ? String.fromCodePoint(
                      ...codePoints.split('-').map((code) => parseInt(code, 16))
                    )
                  : avatar
              )
            }
            onRemove={emoji || image ? () => pick(null) : undefined}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
};
