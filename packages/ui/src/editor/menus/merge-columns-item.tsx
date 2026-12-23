import type { Editor } from '@tiptap/core';
import { Rows2 } from 'lucide-react';
import { toast } from 'sonner';

import { isInColumns, mergeColumns } from '@colanode/ui/lib/merge-columns';

export const MergeColumnsItem = ({
  editor,
  blockId,
  onDone,
}: {
  editor: Editor;
  blockId: string | null;
  onDone: () => void;
}) => {
  if (!editor.isEditable || !isInColumns(editor, blockId)) return null;
  return (
    <button
      type="button"
      role="menuitem"
      className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent focus:bg-accent"
      onClick={() => {
        if (!mergeColumns(editor, blockId))
          toast.error('These columns cannot be merged here.');
        onDone();
      }}
    >
      <Rows2 className="size-4" />
      Merge into one column
    </button>
  );
};
