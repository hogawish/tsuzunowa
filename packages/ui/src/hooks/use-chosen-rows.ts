import { useRef, useState } from 'react';
import { toast } from 'sonner';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { callerReportsUnsaved } from '@colanode/ui/lib/nodes';

/**
 * Changes the rows a view is narrowed to. The selection is saved in the view,
 * so every change here is a change for everyone who uses it.
 */
export const useChosenRows = () => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const canEdit = !!database.canEdit && !database.isLocked && !database.shared;
  const [isSaving, setIsSaving] = useState(false);
  const saving = useRef(false);

  const update = async (change: (draft: LocalDatabaseViewNode) => void) => {
    if (!canEdit || saving.current) return false;
    saving.current = true;
    setIsSaving(true);
    try {
      // Keep the current view and table selection until the worker accepts
      // the write. An optimistic restriction would remount the table early.
      const transaction = workspace.collections.nodes.update(
        view.id,
        { optimistic: false, metadata: callerReportsUnsaved },
        (draft) => {
          if (draft.type !== 'database_view' || draft.parentId !== database.id)
            throw new Error('The view is unavailable.');
          change(draft);
        }
      );
      await transaction.isPersisted.promise;
      return true;
    } catch {
      toast.error('Could not save chosen rows.');
      return false;
    } finally {
      saving.current = false;
      setIsSaving(false);
    }
  };

  return {
    canEdit,
    isSaving,
    /** Narrows the view to these rows, alone or beside the ones it has. */
    show: (ids: readonly string[], mode: 'replace' | 'add') => {
      // An empty selection would leave everyone with an empty view.
      if (ids.length === 0) return Promise.resolve(false);
      return update((draft) => {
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
