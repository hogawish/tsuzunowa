import { eq, useLiveQuery } from '@tanstack/react-db';
import { createContext, ReactNode, useContext, useMemo } from 'react';

import { collections } from '@colanode/ui/collections';

export type Archive = { rootId: string; at: string; by: string };

const ArchivesContext = createContext<ReadonlyMap<string, Archive>>(new Map());

/** What is archived in the spaces this person can read, by its id. */
export const useArchives = () => useContext(ArchivesContext);

/** Reads it once for all links, rows and pages on the screen. */
export const ArchivesProvider = ({
  userId,
  children,
}: {
  userId: string;
  children: ReactNode;
}) => {
  const { data } = useLiveQuery(
    (q) =>
      q
        .from({ metadata: collections.metadata })
        .where(({ metadata }) => eq(metadata.namespace, `archive.${userId}`)),
    [userId]
  );
  const archives = useMemo(
    () =>
      new Map(
        (data ?? []).map((item) => [
          item.key,
          JSON.parse(item.value) as Archive,
        ])
      ),
    [data]
  );
  return (
    <ArchivesContext.Provider value={archives}>
      {children}
    </ArchivesContext.Provider>
  );
};
