import { usePacedMutations } from '@tanstack/react-db';
import { useCallback, useMemo } from 'react';

import { LocalNode } from '@colanode/client/types';
import { clearCell, FieldAttributes, FieldValue } from '@colanode/core';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  applyNodeTransaction,
  applySharedRecordTransaction,
} from '@colanode/ui/lib/nodes';
import { saveWhileTyping } from '@colanode/ui/lib/typing-saves';

interface Options {
  field: FieldAttributes;
}

export const useRecordField = <T extends FieldValue>({ field }: Options) => {
  const record = useRecord();
  const workspace = useWorkspace();

  const mutate = usePacedMutations<(current: T | null) => T | null, LocalNode>({
    onMutate: (change) => {
      // A box can save its text because its row was deleted.
      if (!workspace.collections.nodes.has(record.id)) return;
      workspace.collections.nodes.update(record.id, (draft) => {
        if (draft.type !== 'record') return;
        // The cell on the screen can be older than what is stored by now.
        const nextValue = change(
          (draft.fields[field.id] as T | undefined) ?? null
        );
        if (nextValue === null) {
          // Leaving the box without a value is not emptying it.
          if (!draft.fields[field.id]) return;
          const rest: Record<string, FieldValue> = { ...draft.fields };
          if (record.saveSharedRecord) delete rest[field.id];
          else clearCell(rest, field.id, field);
          draft.fields = rest;
        } else {
          draft.fields[field.id] = nextValue;
        }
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

  const value = useMemo(() => {
    return (record.fields[field.id] as T | undefined) ?? null;
  }, [record.fields, field.id]) as T | null;

  const setValue = useCallback((next: T) => mutate(() => next), [mutate]);
  const clearValue = useCallback(() => mutate(() => null), [mutate]);

  return { value, setValue, clearValue, changeValue: mutate };
};
