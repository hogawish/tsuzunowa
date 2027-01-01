import { CircleAlert, X } from 'lucide-react';
import type { ReactNode } from 'react';

import {
  previousFieldIds,
  type FieldAttributes,
  type FieldValue,
} from '@colanode/core';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { fieldTypeName } from '@colanode/ui/lib/field-types';
import { cn } from '@colanode/ui/lib/utils';

/**
 * A cell with a value from before the type of its column was changed, which
 * the new type cannot hold. A sign and a dashed line, not only the colour, tell
 * it from a real value or option. The text gives way as soon as someone starts to
 * enter a new value in `children`.
 */
export const RecordOriginalValue = ({
  field,
  original,
  readOnly,
  wrap,
  children,
}: {
  field: FieldAttributes;
  original: string;
  readOnly?: boolean;
  wrap?: boolean;
  children: ReactNode;
}) => {
  const record = useRecord();
  const workspace = useWorkspace();
  const canEdit = record.canEdit && !readOnly && !record.saveSharedRecord;
  const isCheckbox = field.type === 'boolean';
  const hidden =
    !isCheckbox && canEdit && 'group-focus-within/original:invisible';
  const explanation = `Not converted to ${fieldTypeName(field.type)}. This is the original value.`;

  const remove = () => {
    workspace.collections.nodes.update(record.id, (draft) => {
      if (draft.type !== 'record') return;
      const fields: Record<string, FieldValue> = { ...draft.fields };
      for (const id of previousFieldIds(field)) delete fields[id];
      draft.fields = fields;
    });
  };

  return (
    <div
      className="group/original relative flex h-full w-full min-w-0 flex-row items-center gap-1"
      title={`${original}\n\n${explanation}`}
    >
      {canEdit && (
        <div className={isCheckbox ? 'shrink-0' : 'absolute inset-0'}>
          {children}
        </div>
      )}
      <CircleAlert
        role="img"
        aria-label={explanation}
        className={cn(
          'pointer-events-none size-3.5 shrink-0 text-muted-foreground',
          wrap && 'mt-1.5 self-start',
          hidden
        )}
      />
      <span
        data-original-value
        className={cn(
          'pointer-events-none min-w-0 flex-1 pr-0.5 text-sm leading-6 text-muted-foreground italic underline decoration-dashed underline-offset-4',
          wrap ? 'break-words whitespace-pre-wrap' : 'truncate',
          hidden
        )}
      >
        {original}
      </span>
      {canEdit && (
        <button
          type="button"
          aria-label="Remove the original value"
          title="Remove the original value"
          className="relative shrink-0 cursor-pointer rounded-sm text-muted-foreground opacity-0 group-hover/original:opacity-100 hover:bg-accent focus-visible:opacity-100"
          onClick={remove}
        >
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
};
