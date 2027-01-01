import { createContext } from 'react';

/**
 * Where a row that is open on a shared page says whether it has text that is
 * not saved. Reading the page again would close the row and lose it.
 */
export const SharedDraftsContext = createContext<
  ((hasDraft: () => boolean) => () => void) | null
>(null);
