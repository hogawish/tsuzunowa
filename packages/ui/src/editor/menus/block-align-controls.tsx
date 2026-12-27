// Added in the Tsuzunowa fork.
import type { Editor } from '@tiptap/core';
import { AlignCenter, AlignLeft, AlignRight } from 'lucide-react';

import { alignBlock, currentAlignment } from '@colanode/ui/lib/block-align';
import { cn } from '@colanode/ui/lib/utils';

const alignments = [
  ['left', 'Align left', AlignLeft],
  ['center', 'Align center', AlignCenter],
  ['right', 'Align right', AlignRight],
] as const;

export const BlockAlignControls = ({
  editor,
  blockId,
  onApplied,
}: {
  editor: Editor;
  blockId: string | null;
  onApplied: () => void;
}) => {
  const current = currentAlignment(editor, blockId);
  if (!current) return null;
  return (
    <div className="flex items-center justify-between">
      <span className="text-xs font-medium">Alignment</span>
      <div role="group" aria-label="Alignment" className="flex gap-1">
        {alignments.map(([alignment, label, Icon]) => (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={alignment === current}
            key={alignment}
            aria-label={label}
            title={label}
            className={cn(
              'rounded border p-1.5 hover:bg-accent',
              alignment === current &&
                'bg-accent outline-2 outline-offset-1 outline-foreground'
            )}
            onClick={() => {
              if (alignBlock(editor, blockId, alignment)) onApplied();
            }}
          >
            <Icon className="size-4" />
          </button>
        ))}
      </div>
    </div>
  );
};
