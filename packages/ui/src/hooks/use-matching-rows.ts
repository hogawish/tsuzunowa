import { useEffect, useRef, useState } from 'react';

import type { MatchingRecord } from '@colanode/client/queries';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  buildFieldsById,
  buildRecordsPredicate,
} from '@colanode/ui/hooks/use-records-query';

/**
 * Every row the view matches, also those the table has not read. The local
 * database is asked only while `enabled`, so a table nobody selects rows in
 * costs nothing. `rows` is what there was then: call `read` before acting.
 */
export const useMatchingRows = (enabled: boolean) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const [rows, setRows] = useState<MatchingRecord[]>();

  const read = async (): Promise<MatchingRecord[]> =>
    window.colanode.executeQuery({
      type: 'record.matching.list',
      userId: workspace.userId,
      databaseId: database.id,
      predicate: buildRecordsPredicate(
        workspace,
        view.filters,
        buildFieldsById(database.fields),
        view.recordIds
      ),
      fields: database.fields,
      ...(view.keyword && { keyword: view.keyword }),
    });
  const latest = useRef(read);
  latest.current = read;

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    latest.current().then(
      (rows) => {
        if (!stopped) setRows(rows);
      },
      // The rows that were read can still be selected and changed.
      () => undefined
    );
    return () => {
      stopped = true;
      setRows(undefined);
    };
  }, [enabled]);

  return { rows: enabled ? rows : undefined, read };
};
