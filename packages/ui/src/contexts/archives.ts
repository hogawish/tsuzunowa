import { createContext, useContext } from 'react';

export type Archive = { rootId: string; at: string; by: string };

export const ArchivesContext = createContext<ReadonlyMap<string, Archive>>(
  new Map()
);

/** What is archived in the spaces this person can read, by its id. */
export const useArchives = () => useContext(ArchivesContext);
