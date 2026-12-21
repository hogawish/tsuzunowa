import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

/**
 * How many rows a view reads before the reader asks for more. One page can
 * carry a dozen tables, and this number is paid once per table every time
 * the page is opened, so it decides how long the page takes to draw.
 */
export const ROWS_PER_PAGE_OPTIONS = [10, 25, 50, 100] as const;

export const DEFAULT_ROWS_PER_PAGE = 25;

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
