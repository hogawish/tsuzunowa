import { JSONContent } from '@tiptap/core';

import { getToggleHeadingLevel } from '@colanode/core';
import {
  defaultClasses,
  toggleHeadingClasses,
} from '@colanode/ui/editor/classes';
import { NodeChildrenRenderer } from '@colanode/ui/editor/renderers/node-children';
import { useToggleOpen } from '@colanode/ui/hooks/use-toggle-open';
import { blockBackgroundClass } from '@colanode/ui/lib/block-formatting';
import { cn } from '@colanode/ui/lib/utils';

interface ToggleRendererProps {
  node: JSONContent;
  keyPrefix: string | null;
}

// Read-only rendering (previews etc.): a native <details> element.
export const ToggleRenderer = ({ node, keyPrefix }: ToggleRendererProps) => {
  const [summary, ...children] = node.content ?? [];
  const [open, setOpen] = useToggleOpen(node.attrs?.id);
  const level = getToggleHeadingLevel(node.attrs?.headingLevel);
  const summaryContent = summary?.content?.length ? (
    <NodeChildrenRenderer node={summary} keyPrefix={`${keyPrefix}-summary`} />
  ) : (
    'Details'
  );
  return (
    <details
      open={open}
      data-document-block={node.attrs?.id}
      className={cn(
        defaultClasses.toggle,
        blockBackgroundClass(node.attrs?.blockBackground)
      )}
    >
      <summary
        data-document-block={summary?.attrs?.id}
        className="cursor-pointer"
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            (event.target instanceof Element &&
              event.target.closest(
                'a[href], button, input, select, textarea, label'
              ))
          ) {
            return;
          }

          const details = event.currentTarget.parentElement;
          if (!(details instanceof HTMLDetailsElement)) return;

          event.preventDefault();
          // A block link can temporarily reveal this toggle. Use its actual
          // state so the next explicit click still does what the reader expects.
          details.open = !details.open;
          setOpen(details.open);
        }}
      >
        {level ? (
          <span
            role="heading"
            aria-level={level}
            className={toggleHeadingClasses[level]}
          >
            {summaryContent}
          </span>
        ) : (
          summaryContent
        )}
      </summary>
      <div className="pl-4">
        <NodeChildrenRenderer
          node={{ ...node, content: children }}
          keyPrefix={keyPrefix}
        />
      </div>
    </details>
  );
};
