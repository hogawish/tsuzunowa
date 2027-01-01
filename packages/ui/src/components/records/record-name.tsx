import { usePacedMutations } from '@tanstack/react-db';
import { useEffect, useRef } from 'react';

import { LocalNode } from '@colanode/client/types';
import { Input } from '@colanode/ui/components/ui/input';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useTextBox } from '@colanode/ui/hooks/use-text-box';
import {
  applyNodeTransaction,
  applySharedRecordTransaction,
} from '@colanode/ui/lib/nodes';
import { focusUnasked } from '@colanode/ui/lib/own-input';
import { saveWhileTyping } from '@colanode/ui/lib/typing-saves';
import { cn } from '@colanode/ui/lib/utils';

export const RecordName = ({
  hugsText,
}: {
  /** Only as wide as the name, to have what follows right behind it. */
  hugsText?: boolean;
}) => {
  const workspace = useWorkspace();
  const record = useRecord();

  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!record.canEdit) return;

    const timeoutId = setTimeout(() => {
      if (inputRef.current) focusUnasked(inputRef.current);
    }, 0);

    return () => clearTimeout(timeoutId);
  }, [record.canEdit, inputRef]);

  const mutate = usePacedMutations<(current: string) => string, LocalNode>({
    onMutate: (edit) => {
      workspace.collections.nodes.update(record.id, (draft) => {
        if (draft.type !== 'record') {
          return;
        }

        draft.name = edit(draft.name ?? '');
        record.onSharedEdit?.({ name: draft.name, fields: {} });
      });
    },
    mutationFn: async ({ transaction }) => {
      if (record.saveSharedRecord)
        return applySharedRecordTransaction(
          transaction,
          record.saveSharedRecord
        );
      await applyNodeTransaction(workspace.userId, transaction);
    },
    strategy: saveWhileTyping(),
  });

  const box = useTextBox({
    value: record.name ?? '',
    onEdit: (edit) => {
      if (record.sharedDraft)
        record.sharedDraft.change({
          name: edit(record.name ?? ''),
          fields: {},
        });
      else mutate(edit);
    },
  });

  return (
    <Input
      {...box}
      readOnly={!record.canEdit}
      ref={inputRef}
      className={cn(
        'h-auto font-heading border-b border-none pl-1 md:text-4xl text-2xl leading-normal font-bold shadow-none focus-visible:ring-0',
        hugsText &&
          'min-w-0 supports-[field-sizing:content]:w-auto field-sizing-content'
      )}
      placeholder="Unnamed"
    />
  );
};
