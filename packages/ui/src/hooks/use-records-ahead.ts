import { useEffect } from 'react';
import { useInView } from 'react-intersection-observer';

import { databaseAheadRowLimit, SpecialId } from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { fetchDatabaseAhead } from '@colanode/ui/lib/database-ahead';

// A speculative first page only. Display, pagination and the end of sync
// remain derived from the ordinary local query and stream.
export const useRecordsAhead = (syncing: boolean, rowsPerPage: number) => {
  const { userId } = useWorkspace();
  const { id: databaseId, rootId, shared } = useDatabase();
  const view = useDatabaseView();
  const sort = view.sorts[0];
  const enabled =
    syncing &&
    !!rootId &&
    !shared &&
    !view.keyword &&
    !view.manualSort &&
    !view.recordIds &&
    !view.filters.length &&
    view.sorts.length <= 1 &&
    (!sort || sort.fieldId === SpecialId.Name);
  // Keep visibility current while searching. A skipped observer retains its
  // previous result, which may describe a table scrolled out of sight.
  const { ref, inView } = useInView({
    skip: !syncing || !!shared,
    fallbackInView: false,
  });
  const direction = sort?.direction;
  const limit = Math.min(databaseAheadRowLimit, rowsPerPage);
  useEffect(() => {
    if (!enabled || !inView) return;
    let left = false;
    void fetchDatabaseAhead(
      {
        type: 'database.ahead.fetch',
        userId,
        databaseId,
        rootId,
        rows: direction
          ? {
              limit,
              nameDirection: direction,
              locale: navigator.language.toLowerCase().startsWith('ja')
                ? 'ja'
                : 'und',
            }
          : { limit },
      },
      () => left
    );
    return () => {
      left = true;
    };
  }, [userId, databaseId, rootId, enabled, inView, direction, limit]);
  return ref;
};
