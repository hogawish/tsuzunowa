import { useCallback } from 'react';

import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { generateViewFieldIndex } from '@colanode/ui/lib/databases';

/** Puts a field of the view behind another one, or first with `'name'`. */
export const useMoveViewField = () => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();

  return useCallback(
    (fieldId: string, after: string) => {
      workspace.collections.nodes.update(view.id, (draft) => {
        if (draft.type !== 'database_view') {
          return;
        }

        const newIndex = generateViewFieldIndex(
          database.fields,
          Object.values(draft.fields ?? {}),
          fieldId,
          after
        );

        if (newIndex === null) {
          return;
        }

        const draftField = draft.fields?.[fieldId];
        if (draftField && draftField.index === newIndex) {
          return;
        }

        if (draftField) {
          draftField.index = newIndex;
          return;
        }

        draft.fields = {
          ...draft.fields,
          [fieldId]: {
            id: fieldId,
            index: newIndex,
          },
        };
      });
    },
    [workspace.collections, database.fields, view.id]
  );
};
