import { DatabaseViewSortAttributes } from '@colanode/core';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';

interface Options {
  viewId: string;
  sortId: string;
}

/** Changes a sort of the view in context, for this person only. */
export const useViewSort = ({ sortId }: Options) => {
  const { changeSorts } = useDatabaseView();

  return {
    updateSort: (nextSort: DatabaseViewSortAttributes) =>
      changeSorts((sorts) =>
        sorts.map((sort) =>
          sort.id === sortId ? { ...nextSort, id: sortId } : sort
        )
      ),
    removeSort: () =>
      changeSorts((sorts) => sorts.filter((sort) => sort.id !== sortId)),
  };
};
