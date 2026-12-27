import { Editor } from '@tiptap/core';
import { toast } from 'sonner';

import { BlockAlignControls } from '@colanode/ui/editor/menus/block-align-controls';
import {
  blockTypes,
  canConvertBlock,
  convertBlock,
  currentBackground,
  currentTextColor,
  findFormattingBlock,
  formatBlockText,
  setBlockBackground,
  type BlockKind,
} from '@colanode/ui/lib/block-formatting';
import { containerIcon } from '@colanode/ui/lib/container';
import { editContainer } from '@colanode/ui/lib/container-actions';
import { editorColors, editorTextColors } from '@colanode/ui/lib/editor';
import { cn } from '@colanode/ui/lib/utils';

export const BlockFormatControls = ({
  editor,
  blockId,
  onApplied,
}: {
  editor: Editor;
  blockId: string | null;
  onApplied: () => void;
}) => {
  const target = findFormattingBlock(editor, blockId);
  if (!editor.isEditable || !target) return null;
  const apply = (action: () => boolean) => {
    if (action()) onApplied();
    else
      toast.error(
        'This change cannot be applied to this block without changing its structure.'
      );
  };
  const container =
    target.node.type.name === 'blockquote' &&
    target.node.attrs.container === true;
  const icon = containerIcon(target.node.attrs.icon);
  const icons = ['💡', '📌', '✅', '⚠️', '💬', '📝'];
  if (icon && !icons.includes(icon)) icons.push(icon);
  const hasText = target.node.textContent.length > 0;
  const current = {
    color: currentTextColor(target.node),
    background: currentBackground(target.node),
  };
  return (
    <div className="space-y-2 border-b px-2 py-2 mb-1">
      {editor.schema.nodes.blockquote?.spec.attrs?.container && (
        <>
          <button
            type="button"
            role="menuitem"
            className="block w-full rounded px-1 py-1 text-left text-sm hover:bg-accent"
            onClick={() =>
              apply(() =>
                editContainer(editor, blockId, container ? 'unwrap' : 'wrap')
              )
            }
          >
            {container ? 'Unwrap container' : 'Wrap in container'}
          </button>
          {container && (
            <label className="flex items-center justify-between text-xs font-medium">
              Container icon
              <select
                className="rounded border bg-popover p-1 text-sm"
                value={icon ?? ''}
                onChange={(event) =>
                  apply(() =>
                    editContainer(editor, blockId, 'icon', event.target.value)
                  )
                }
              >
                <option value="">None</option>
                {icons.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}
      <label className="block text-xs font-medium">
        Turn into
        <select
          aria-label="Turn into"
          className="mt-1 w-full rounded border bg-popover px-2 py-1 text-sm"
          disabled={!canConvertBlock(target.node)}
          value=""
          onChange={(event) =>
            apply(() =>
              convertBlock(editor, blockId, event.target.value as BlockKind)
            )
          }
        >
          <option value="" disabled>
            Choose block type…
          </option>
          {blockTypes
            .filter(([value]) => {
              const toggle = value.startsWith('toggle');
              return target.node.type.name === 'toggle'
                ? toggle
                : !toggle || !!editor.schema.nodes.toggle;
            })
            .map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
        </select>
      </label>
      <div className="text-xs font-medium">Format</div>
      <div className="flex flex-wrap gap-1">
        {(
          [
            ['bold', 'Bold', 'B'],
            ['italic', 'Italic', 'I'],
            ['underline', 'Underline', 'U'],
            ['strike', 'Strikethrough', 'S'],
            ['code', 'Inline code', '</>'],
          ] as const
        ).map(([mark, label, text]) => (
          <button
            type="button"
            role="menuitem"
            key={mark}
            aria-label={label}
            title={label}
            disabled={!hasText || !editor.schema.marks[mark]}
            className="rounded border px-2 py-1 text-sm hover:bg-accent disabled:opacity-40"
            onClick={() => apply(() => formatBlockText(editor, blockId, mark))}
          >
            {text}
          </button>
        ))}
      </div>
      <BlockAlignControls
        editor={editor}
        blockId={blockId}
        onApplied={onApplied}
      />
      {(['color', 'background'] as const).map((mode) => {
        const label = mode === 'color' ? 'Text color' : 'Background color';
        const colors = mode === 'color' ? editorTextColors : editorColors;
        const chosen = colors.find(({ color }) => color === current[mode]);
        return (
          <details key={mode}>
            <summary className="cursor-pointer py-1 text-sm">
              {label}
              <span className="float-right text-xs leading-5 text-muted-foreground">
                {chosen?.name ?? 'Mixed'}
              </span>
            </summary>
            <div
              role="group"
              aria-label={label}
              className="flex flex-wrap gap-1 py-1"
            >
              {colors.map((color) => (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={color === chosen}
                  key={color.color}
                  aria-label={`${mode === 'color' ? 'Text' : 'Background'}: ${color.name}`}
                  title={color.name}
                  disabled={mode === 'color' && !hasText}
                  className={cn(
                    'size-7 rounded border text-sm hover:outline hover:outline-1',
                    mode === 'color' ? color.textClass : color.bgClass,
                    mode === 'color' &&
                      color.color === 'default' &&
                      'document-default-ink',
                    color.fixed && 'dark:bg-white',
                    color === chosen &&
                      'outline-2 outline-offset-1 outline-foreground hover:outline-2'
                  )}
                  onClick={() =>
                    apply(() =>
                      mode === 'color'
                        ? formatBlockText(editor, blockId, 'color', color.color)
                        : setBlockBackground(editor, blockId, color.color)
                    )
                  }
                >
                  {color.color === 'default' ? '×' : 'A'}
                </button>
              ))}
            </div>
          </details>
        );
      })}
    </div>
  );
};
