import { type NodeViewProps } from '@tiptap/core';
import { NodeViewContent, NodeViewWrapper } from '@tiptap/react';
import { ChevronRight } from 'lucide-react';
import { useEffect, useLayoutEffect } from 'react';

import { getToggleHeadingLevel } from '@colanode/core';
import { defaultClasses } from '@colanode/ui/editor/classes';
import { useToggleOpen } from '@colanode/ui/hooks/use-toggle-open';
import {
  setToggleClosed,
  takeCreatedToggle,
  type ToggleStorage,
} from '@colanode/ui/lib/toggle-state';
import { cn } from '@colanode/ui/lib/utils';

export const ToggleNodeView = ({ node, editor }: NodeViewProps) => {
  const hasBody = node.childCount > 1;
  const id: string | null = node.attrs.id ?? null;
  const [open, setOpen] = useToggleOpen(id);
  const level = getToggleHeadingLevel(node.attrs.headingLevel);

  useLayoutEffect(() => {
    if (id && takeCreatedToggle(editor, id)) setOpen(true);
  }, [editor, id, setOpen]);

  useLayoutEffect(() => {
    if (id) setToggleClosed(editor, id, !open);
  }, [editor, id, open]);

  // The editor asks us to open (Enter on the summary, Tab into this toggle).
  useEffect(() => {
    const storage = editor.storage as unknown as { toggle?: ToggleStorage };
    const listeners = storage.toggle?.listeners;
    if (!listeners || !id) {
      return;
    }

    const listener = (toggleId: string) => {
      if (toggleId === id) {
        setOpen(true);
      }
    };

    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [editor, id, setOpen]);

  return (
    <NodeViewWrapper
      data-id={node.attrs.id}
      data-type="toggle"
      data-open={open ? 'true' : 'false'}
      data-heading-level={level ?? undefined}
      className={defaultClasses.toggle}
    >
      <button
        type="button"
        contentEditable={false}
        aria-label={open ? 'Collapse' : 'Expand'}
        aria-expanded={open}
        className={cn(
          'absolute left-0 top-1 flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted',
          level === 1 && 'top-3',
          level === 2 && 'top-2',
          !hasBody && 'opacity-40'
        )}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight
          className={cn('size-4 transition-transform', open && 'rotate-90')}
        />
      </button>
      <NodeViewContent
        className={cn(
          'pl-7',
          // TipTap wraps the children in an inner div[data-node-view-content-react].
          // Those with the attribute are hidden by it, but can still be found.
          !open &&
            '[&>[data-node-view-content-react]>*:not(:first-child,[hidden])]:hidden'
        )}
      />
    </NodeViewWrapper>
  );
};
