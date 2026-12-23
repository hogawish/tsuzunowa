import { useDatabaseSyncing } from '@colanode/ui/hooks/use-database-syncing';

/** How many records there are, or at least are when more can still arrive. */
export const RecordCount = ({ count }: { count: number }) => {
  const syncing = useDatabaseSyncing();
  return (
    <span title={syncing ? 'Still syncing' : undefined}>
      {count.toLocaleString()}
      {syncing && '+'}
    </span>
  );
};
