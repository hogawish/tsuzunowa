import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

/**
 * How many rows a view reads before the reader asks for more. One page can
 * carry a dozen tables, and this number is paid once per table every time
 * the page is opened, so it decides how long the page takes to draw.
 */
export const ROWS_PER_PAGE_OPTIONS = [10, 25, 50, 100] as const;

export const DEFAULT_ROWS_PER_PAGE = 25;

/**
 * How many rows each later page reads. Only the first page is paid by every
 * table on the page at once, which is what the setting above is for. Once a
 * reader is scrolling one table, they are reading that table alone, and a
 * small page here only means asking many more times to reach the end.
 */
export const LATER_ROWS_PER_PAGE = 100;

export const laterRowsPerPage = (first: number): number =>
  Math.max(first, LATER_ROWS_PER_PAGE);

export const METADATA_ROWS_PER_PAGE_KEY = 'database.rowsPerPage';

export const isRowsPerPage = (value: unknown): value is number =>
  typeof value === 'number' &&
  (ROWS_PER_PAGE_OPTIONS as readonly number[]).includes(value);

export const isRowCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * The reader's own default. It is kept on this device rather than on the
 * view, so that how much someone reads at a time is never a change other
 * people see.
 */
export const useDefaultRowsPerPage = (): number => {
  const [value] = useMetadata<number>('app', METADATA_ROWS_PER_PAGE_KEY);
  return isRowsPerPage(value) ? value : DEFAULT_ROWS_PER_PAGE;
};

/**
 * What the view in context reads: its own setting when it carries one, and
 * otherwise the reader's default. A view may carry a count the menu does
 * not offer, so any whole count above zero is honoured.
 */
export const useRowsPerPage = (): number => {
  const view = useDatabaseView();
  const fallback = useDefaultRowsPerPage();
  return isRowCount(view.rowsPerPage) ? view.rowsPerPage : fallback;
};
