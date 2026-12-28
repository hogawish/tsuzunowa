import { isEqual } from 'lodash-es';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import type {
  DatabaseViewFilterAttributes,
  DatabaseViewSortAttributes,
} from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';
import { callerReportsUnsaved } from '@colanode/ui/lib/nodes';
import {
  adaptPersonalView,
  applyPersonalView,
  changePersonalFilter,
  changePersonalSorts,
  hasSharedViewMoved,
  isPersonalViewEmpty,
  mergePersonalView,
  parsePersonalView,
  type PersonalView,
  prunePersonalView,
  withoutMissingFields,
} from '@colanode/ui/lib/personal-view';

// A view can be on one page twice. While one of them saves, the other must not
// take the changes for saved: the write can still be refused.
const applying = new Set<string>();

/** Hands out the same object as long as nothing in it changed. */
const useSteady = <T>(value: T): T => {
  const steady = useRef(value);
  if (!isEqual(steady.current, value)) steady.current = value;
  return steady.current;
};

/**
 * The filters and sorts of a view as this person sees them. What they change
 * is kept on this device, like the tab they opened last, so nobody else's rows
 * move and nothing is sent. An editor can then write it into the view.
 */
export const usePersonalView = (view: LocalDatabaseViewNode) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const [stored, setStored] = useMetadata<unknown>(
    workspace.userId,
    `${view.id}.personalView`
  );
  const [isApplying, setIsApplying] = useState(false);

  const kept = useMemo(
    () => adaptPersonalView(parsePersonalView(stored), database.fields),
    [stored, database.fields]
  );
  // Two changes can come before the next render, so the second one has to
  // start from the first and not from what is on screen.
  const latest = useRef(kept);
  latest.current = kept;

  const store = (next: PersonalView) => {
    latest.current = next;
    setStored(isPersonalViewEmpty(next) ? undefined : next);
  };

  const personal = prunePersonalView(
    view,
    withoutMissingFields(
      kept,
      database.fields.map((field) => field.id)
    )
  );
  const shown = mergePersonalView(view, personal);

  // Once the shared view says the same, there is nothing personal left. Kept
  // any longer, it would come back when somebody changes the view again.
  useEffect(() => {
    if (stored === undefined || applying.has(view.id)) return;
    const pruned = prunePersonalView(view, latest.current);
    if (!isEqual(pruned, latest.current)) store(pruned);
  }, [view, stored, isApplying]);

  const canApply = database.canEdit && !database.isLocked && !database.shared;

  const apply = async () => {
    if (!canApply || applying.has(view.id)) return;
    applying.add(view.id);
    setIsApplying(true);
    try {
      const transaction = workspace.collections.nodes.update(
        view.id,
        { metadata: callerReportsUnsaved },
        (draft) => {
          if (draft.type === 'database_view')
            applyPersonalView(draft, personal);
        }
      );
      await transaction.isPersisted.promise;
    } catch {
      toast.error(
        'Could not change the shared view. Your own filters and sorts are kept.'
      );
    } finally {
      applying.delete(view.id);
      setIsApplying(false);
    }
  };

  return {
    filters: useSteady(shown.filters),
    sorts: useSteady(shown.sorts),
    manualSort: shown.manualSort,
    changeFilter: (id: string, filter: DatabaseViewFilterAttributes | null) =>
      store(changePersonalFilter(view, latest.current, id, filter)),
    changeSorts: (
      change: (
        sorts: DatabaseViewSortAttributes[]
      ) => DatabaseViewSortAttributes[]
    ) => store(changePersonalSorts(view, latest.current, change)),
    changeManualSort: (manualSort: boolean) =>
      store(prunePersonalView(view, { ...latest.current, manualSort })),
    personal: {
      isChanged: !isPersonalViewEmpty(personal),
      hasSharedMoved: hasSharedViewMoved(view, personal),
      canApply,
      isApplying,
      apply,
      discard: () => store({}),
    },
  };
};
