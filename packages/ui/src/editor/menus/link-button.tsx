import { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { Check, Link, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { isValidUrl } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import {
  changeLinkText,
  getLinkTextTarget,
} from '@colanode/ui/lib/link-editing';
import { cn } from '@colanode/ui/lib/utils';

const getUrlFromString = (str: string): string | null => {
  if (isValidUrl(str)) return str;
  // An address of another kind is not a website that lacks its scheme.
  if (/^\s*[a-z][a-z0-9+.-]*:/i.test(str)) return null;
  try {
    if (str.includes('.') && !str.includes(' ')) {
      return new URL(`https://${str}`).toString();
    }
  } catch {
    return null;
  }

  return null;
};

interface LinkButtonProps {
  editor: Editor;
  isOpen: boolean;
  setIsOpen: (isOpen: boolean) => void;
}

export const LinkButton = ({ editor, isOpen, setIsOpen }: LinkButtonProps) => {
  const state = useEditorState({
    editor,
    selector: ({ editor }) => {
      if (!editor) {
        return null;
      }

      const target = getLinkTextTarget(editor);
      return {
        label: target
          ? {
              from: target.from,
              to: target.to,
              blockId: target.blockId,
              href: target.href,
              text: target.text,
            }
          : null,
        isEditable: editor.isEditable,
        isActive: editor.isActive('link'),
        attributes: editor.getAttributes('link'),
      };
    },
  });

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen} modal={true}>
      <PopoverTrigger aria-label="Edit link" disabled={!state?.isEditable}>
        <span
          className={cn(
            'flex h-8 w-8 items-center justify-center rounded-md cursor-pointer hover:bg-input',
            state?.isActive && 'bg-input'
          )}
        >
          <Link className="size-4" />
        </span>
      </PopoverTrigger>

      <PopoverContent align="start" className="z-[9999] min-w-0 p-1">
        <form
          className="flex flex-row items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const input = e.currentTarget[0] as HTMLInputElement;
            const url = getUrlFromString(input.value);
            if (url) {
              editor.chain().focus().setLink({ href: url }).run();
            }

            setIsOpen(false);
          }}
        >
          <Input
            aria-label="Link URL"
            placeholder="Write or paste link"
            className="border-0"
            defaultValue={state?.attributes.href || ''}
          />
          {state?.attributes.href ? (
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={(e) => {
                e.preventDefault();
                editor.chain().focus().unsetLink().run();
                setIsOpen(false);
              }}
            >
              <Trash2 className="size-4" />
            </Button>
          ) : (
            <Button
              type="submit"
              variant="outline"
              size="icon"
              aria-label="Save link URL"
            >
              <Check className="size-4" />
            </Button>
          )}
        </form>
        {state?.label && (
          <form
            // Not its place, which moves when others write above it.
            key={JSON.stringify([
              state.label.blockId,
              state.label.href,
              state.label.text,
            ])}
            className="mt-1 flex flex-row items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const label = new FormData(event.currentTarget).get('label');
              if (
                typeof label !== 'string' ||
                !changeLinkText(editor, state.label!, label)
              ) {
                toast.error(
                  'Could not update this link. Select the link again.'
                );
                return;
              }
              setIsOpen(false);
              editor.commands.focus();
            }}
          >
            <Input
              name="label"
              aria-label="Link text"
              placeholder="Display text"
              defaultValue={state.label.text}
              className="border-0"
              required
            />
            <Button
              type="submit"
              variant="outline"
              size="icon"
              aria-label="Save link text"
            >
              <Check className="size-4" />
            </Button>
          </form>
        )}
      </PopoverContent>
    </Popover>
  );
};
