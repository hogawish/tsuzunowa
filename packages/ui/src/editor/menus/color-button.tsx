import { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { Baseline } from 'lucide-react';

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { editorTextColors } from '@colanode/ui/lib/editor';
import { cn } from '@colanode/ui/lib/utils';

export const ColorButton = ({
  editor,
  isOpen,
  setIsOpen,
}: {
  editor: Editor;
  isOpen: boolean;
  setIsOpen: (isOpen: boolean) => void;
}) => {
  const state = useEditorState({
    editor,
    selector: ({ editor }) => {
      if (!editor) {
        return null;
      }

      return {
        isEditable: editor.isEditable,
        activeColor: editorTextColors.find((editorColor) =>
          editor.isActive('color', { color: editorColor.color })
        ),
      };
    },
  });

  const activeColor = state?.activeColor ?? editorTextColors[0]!;
  const isDocument = editor.state.doc.type.name === 'doc';

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen} modal={true}>
      <PopoverTrigger>
        <span className="flex size-8 items-center justify-center rounded-md cursor-pointer hover:bg-input">
          <Baseline
            className={cn(
              'size-4',
              activeColor.textClass,
              isDocument &&
                activeColor.color === 'default' &&
                'document-default-ink',
              activeColor.fixed && 'dark:rounded-sm dark:bg-white'
            )}
          />
        </span>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        className="max-h-[var(--radix-popover-content-available-height)] overflow-x-hidden overflow-y-auto rounded-md p-1"
      >
        <div className="px-2 py-1.5 text-sm font-medium">Color</div>
        <div>
          {editorTextColors.map((color) => (
            <button
              key={`text-color-${color.color}`}
              onClick={() => {
                if (color.color === 'default') {
                  editor.commands.unsetColor();
                } else {
                  editor.chain().focus().setColor(color.color).run();
                }
                setIsOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-input cursor-pointer"
            >
              <div
                className={cn(
                  'relative inline-flex size-6 items-center justify-center overflow-hidden rounded bg-muted shadow',
                  color.fixed && 'dark:bg-white'
                )}
              >
                <span
                  className={cn(
                    'font-medium',
                    color.textClass,
                    isDocument &&
                      color.color === 'default' &&
                      'document-default-ink'
                  )}
                >
                  A
                </span>
              </div>
              <span>{color.name}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
};
