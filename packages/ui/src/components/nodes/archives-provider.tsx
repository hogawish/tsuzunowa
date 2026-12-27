import { eq, useLiveQuery } from '@tanstack/react-db';
import { type ReactNode, useMemo } from 'react';

import { collections } from '@colanode/ui/collections';
import { type Archive, ArchivesContext } from '@colanode/ui/contexts/archives';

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
