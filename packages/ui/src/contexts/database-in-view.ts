import { createContext, useContext } from 'react';

interface DatabaseInViewContextProps {
  /** Whether the reader has had the database on screen. */
  inView: boolean;
  /** Goes on the element that stands for the database on the page. */
  ref?: (element: Element | null) => void;
}

// A database opened by itself is what the reader is looking at.
export const DatabaseInViewContext = createContext<DatabaseInViewContextProps>({
  inView: true,
});

export const useDatabaseInView = () => useContext(DatabaseInViewContext);
