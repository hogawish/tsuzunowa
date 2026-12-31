import { type ReactNode, useState } from 'react';

import type { FieldAttributes, FieldValue } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { type KeptChoice, setCell } from '@colanode/ui/lib/kept-values';
import { copyText } from '@colanode/ui/lib/refused-changes';
import { cn } from '@colanode/ui/lib/utils';

const card =
  'flex min-w-32 max-w-64 flex-1 flex-col gap-0.5 rounded-md border px-2.5 py-2 text-left text-sm';

const Value = ({
  label,
  text,
  children,
}: {
  label: string;
  text: string | null;
  children?: ReactNode;
}) => (
  <>
    <span className="text-xs text-muted-foreground">{label}</span>
    <span
      className={cn(
        'break-words whitespace-pre-wrap',
        text === null && 'text-muted-foreground'
      )}
    >
      {text ?? 'Empty'}
    </span>
    {children}
  </>
);

/**
 * A small mark beside a value that is not the one this person entered without
 * a connection. It leads to both, and one press decides. It is on this device
 * only, and asks for nothing: the value can be used and edited as any other.
 */
export const KeptValueMark = ({
  choice: { kept, mine, current, isOlderType },
  field,
  canEdit,
  className,
}: {
  choice: KeptChoice;
  /** The column. Without one it is the title. */
  field?: FieldAttributes;
  canEdit: boolean;
  className?: string;
}) => {
  const { userId, collections } = useWorkspace();
  const [open, setOpen] = useState(false);

  // Once it is what the place holds, it is no longer kept.
  const enterMine = () => {
    setOpen(false);
    if (!collections.nodes.has(kept.nodeId)) return;
    collections.nodes.update(kept.nodeId, (draft) => {
      if (field) {
        if (draft.type === 'record')
          draft.fields = setCell(
            draft.fields,
            field,
            kept.mine as FieldValue | null
          );
      } else if (draft.type === 'record' || draft.type === 'page') {
        draft.name = mine ?? '';
      }
    });
  };
  const keepCurrent = () => {
    setOpen(false);
    void window.colanode
      .executeMutation({
        type: 'kept.value.forget',
        userId,
        nodeId: kept.nodeId,
        place: kept.place,
        createdAt: kept.createdAt,
      })
      // The mark is still there then.
      .catch(() => {});
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-export-exclude
        aria-label={`You entered another value${field ? ` for ${field.name}` : ' for the title'}`}
        title="You entered another value"
        className={cn(
          'flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-accent',
          className
        )}
      >
        <span aria-hidden className="size-2 rounded-full bg-amber-600" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={8}
        aria-label="Choose a value"
        className="flex max-h-(--radix-popover-content-available-height) w-auto max-w-[calc(100vw-1rem)] gap-2 overflow-y-auto p-2.5"
      >
        {canEdit && !isOlderType ? (
          <button
            type="button"
            className={cn(card, 'cursor-pointer hover:bg-accent')}
            onClick={enterMine}
          >
            <Value label="Your value" text={mine} />
          </button>
        ) : (
          <div className={cn(card, 'bg-muted/50')}>
            <Value label="Your value" text={mine}>
              {mine !== null && (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-1.5 h-7 self-start"
                  onClick={() => copyText(mine)}
                >
                  Copy
                </Button>
              )}
            </Value>
          </div>
        )}
        <button
          type="button"
          className={cn(card, 'cursor-pointer hover:bg-accent')}
          onClick={keepCurrent}
        >
          <Value label="Current value" text={current} />
        </button>
      </PopoverContent>
    </Popover>
  );
};
