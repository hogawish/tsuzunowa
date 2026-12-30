import type { RankedRecordsQueryInput } from '@colanode/client/queries';
import type { LocalRecordNode } from '@colanode/client/types';
import { useRefreshedQuery } from '@colanode/ui/hooks/use-refreshed-query';
import { changesDatabaseRows } from '@colanode/ui/lib/rollups';

const NO_ROWS: LocalRecordNode[] = [];

// A ranked window is fetched from the local database. Coalesce input changes
// during synchronization instead of re-running a sort for every arriving row.
export function useRankedRecords(
  input: RankedRecordsQueryInput | undefined,
  key: string,
  onRead?: (rows: LocalRecordNode[]) => void,
  rollupDatabaseIds: readonly string[] = []
) {
  const result = useRefreshedQuery(
    input,
    key,
    (event) =>
      !!input &&
      'workspace' in event &&
      event.workspace.userId === input.userId &&
      (changesDatabaseRows(event, [input.databaseId, ...rollupDatabaseIds]) ||
        event.type === 'document.updated' ||
        event.type === 'record.activity.updated' ||
        event.type === 'document.deleted' ||
        event.type === 'workspace.deleted'),
    input,
    onRead
  );
  return {
    data: result.data ?? NO_ROWS,
    isReady: !result.isPending && !result.isError,
    isLoading: result.isPending,
    isError: result.isError,
  };
}
