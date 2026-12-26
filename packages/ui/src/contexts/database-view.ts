import { createContext, useContext } from 'react';

import { ViewField } from '@colanode/client/types';
import {
  DatabaseViewFilterAttributes,
  DatabaseViewSortAttributes,
  DatabaseViewLayout,
  SortDirection,
} from '@colanode/core';

interface DatabaseViewContext {
  id: string;
  name: string;
  avatar: string | null | undefined;
  layout: DatabaseViewLayout;
  fields: ViewField[];
  /** The fields that are hidden too, in the order of the view. */
  allFields: ViewField[];
  filters: DatabaseViewFilterAttributes[];
  keyword?: string;
  setKeyword?: (value: string) => void;
  sorts: DatabaseViewSortAttributes[];
  groupBy: string | null | undefined;
  boardCardOrder?: Record<string, readonly string[]>;
  manualSort?: boolean;
  manualRowOrder?: readonly string[];
  /** The rows the view is narrowed to. Undefined when it is not narrowed. */
  recordIds?: readonly string[];
  /**
   * The selection, including while it is turned off. Not saved yet while its
   * first row is being picked.
   */
  chosenRows?: { ids: readonly string[]; enabled: boolean; saved: boolean };
  isChosenRowsOpened?: boolean;
  setChosenRowsOpened?: (open: boolean) => void;
  rowsPerPage?: number | null;
  nameWidth: number;
  /** Long values in a table go on in further lines. */
  wrapCells?: boolean;
  isSearchBarOpened: boolean;
  isSortsOpened: boolean;
  initFieldFilter: (fieldId: string) => void;
  initFieldSort: (fieldId: string, direction: SortDirection) => void;
  isFieldFilterOpened: (fieldId: string) => boolean;
  openSearchBar: () => void;
  closeSearchBar: () => void;
  openSorts: () => void;
  closeSorts: () => void;
  openFieldFilter: (fieldId: string) => void;
  closeFieldFilter: (fieldId: string) => void;
  /**
   * Adds a record that fits the filters, and opens it. A table can leave it
   * closed: the name is then typed in the row.
   */
  createRecord: (
    filters?: DatabaseViewFilterAttributes[],
    options?: { open?: boolean }
  ) => void;
  /** Rows added to the table since its filters, search or sort last changed. */
  newRowIds?: readonly string[];
  addNewRow?: (recordId: string) => void;
  /** The new row whose name is typed in place. */
  namingRowId?: string | null;
  endNaming?: () => void;
}

export const DatabaseViewContext = createContext<DatabaseViewContext>(
  {} as DatabaseViewContext
);

export const useDatabaseView = () => useContext(DatabaseViewContext);
