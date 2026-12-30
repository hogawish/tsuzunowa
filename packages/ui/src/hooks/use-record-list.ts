import { useCallback, useMemo } from 'react';

import type { FieldAttributes, StringArrayFieldValue } from '@colanode/core';
import { useRecordField } from '@colanode/ui/hooks/use-record-field';

/** A cell that holds a list of ids, which are added and taken out one by one. */
export const useRecordList = (field: FieldAttributes) => {
  const { value, changeValue } = useRecordField<StringArrayFieldValue>({
    field,
  });

  const ids = useMemo(() => value?.value ?? [], [value]);
  const setListed = useCallback(
    (id: string, listed: boolean) =>
      changeValue((current) => {
        const others = (current?.value ?? []).filter((other) => other !== id);
        if (listed) others.push(id);
        return others.length ? { type: 'string_array', value: others } : null;
      }),
    [changeValue]
  );

  return { ids, setListed };
};
