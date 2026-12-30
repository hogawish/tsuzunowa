import { useCallback, useRef } from 'react';

import { DatabaseViewFilterAttributes } from '@colanode/core';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';

interface Input {
  viewId: string;
  filterId: string;
}

/** Changes a filter of the view in context, for this person only. */
export const useViewFilter = ({ filterId }: Input) => {
  const { changeFilter } = useDatabaseView();
  const change = useRef(changeFilter);
  change.current = changeFilter;

  const updateFilter = useCallback(
    (nextFilter: DatabaseViewFilterAttributes) =>
      change.current(filterId, { ...nextFilter, id: filterId }),
    [filterId]
  );

  const removeFilter = useCallback(
    () => change.current(filterId, null),
    [filterId]
  );

  return { updateFilter, removeFilter };
};
