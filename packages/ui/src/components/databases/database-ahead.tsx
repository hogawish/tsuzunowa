import { useDatabaseAhead } from '@colanode/ui/hooks/use-database-ahead';

/** Draws nothing. It sits outside what waits for the database to arrive. */
export const DatabaseAhead = ({
  databaseId,
  viewId,
}: {
  databaseId: string;
  viewId?: string;
}) => {
  useDatabaseAhead(databaseId, viewId);
  return null;
};
