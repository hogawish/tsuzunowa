import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

/**
 * Changes the rows a view is narrowed to. The selection is saved in the view,
 * so every change here is a change for everyone who uses it.
 */
export const useChosenRows = () => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const canEdit = !!database.canEdit && !database.isLocked && !database.shared;

  const update = (change: (draft: LocalDatabaseViewNode) => void) => {
    if (!canEdit) return;
    workspace.collections.nodes.update(view.id, (draft) => {
      if (draft.type === 'database_view') change(draft);
    });
  };

  return {
    canEdit,
    /** Narrows the view to these rows, alone or beside the ones it has. */
    show: (ids: readonly string[], mode: 'replace' | 'add') => {
      // An empty selection would leave everyone with an empty view.
      if (ids.length === 0) return;
      update((draft) => {
        const kept = mode === 'add' ? (draft.recordIds ?? []) : [];
        draft.recordIds = [...new Set([...kept, ...ids])];
        draft.recordIdsEnabled = true;
      });
    },
    setEnabled: (value: boolean) =>
      update((draft) => {
        if (draft.recordIds) draft.recordIdsEnabled = value;
      }),
    setChosen: (recordId: string, value: boolean) =>
      update((draft) => {
        // The first row starts a selection that is still off, so nobody's
        // rows disappear while the others are being picked.
        if (!draft.recordIds) {
          if (!value) return;
          draft.recordIdsEnabled = false;
        }
        const rest = (draft.recordIds ?? []).filter((id) => id !== recordId);
        draft.recordIds = value ? [...rest, recordId] : rest;
      }),
    /** Takes the selection off the view, which makes it an ordinary view. */
    remove: () =>
      update((draft) => {
        draft.recordIds = undefined;
        draft.recordIdsEnabled = undefined;
      }),
  };
};
