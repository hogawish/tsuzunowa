import { useNavigate, useRouter } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { match } from 'ts-pattern';

import {
  LocalDatabaseViewNode,
  LocalRecordNode,
  ViewField,
} from '@colanode/client/types';
import {
  compareString,
  SortDirection,
  DatabaseViewFilterAttributes,
  DatabaseViewSortAttributes,
  SpecialId,
  generateId,
  getDatabaseViewLayout,
  IdType,
} from '@colanode/core';
import { BoardView } from '@colanode/ui/components/databases/boards/board-view';
import { CalendarView } from '@colanode/ui/components/databases/calendars/calendar-view';
import { CanvasView } from '@colanode/ui/components/databases/canvas/canvas-view';
import { GalleryView } from '@colanode/ui/components/databases/galleries/gallery-view';
import { ListView } from '@colanode/ui/components/databases/list-view';
import { TableView } from '@colanode/ui/components/databases/tables/table-view';
import { TimelineView } from '@colanode/ui/components/databases/timelines/timeline-view';
import { useDatabase } from '@colanode/ui/contexts/database';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  generateFieldValuesFromFilters,
  getDefaultFieldWidth,
  getDefaultNameWidth,
  getDefaultViewFieldDisplay,
  getInitialFilter,
  readFilters,
} from '@colanode/ui/lib/databases';
import { leaveNode } from '@colanode/ui/lib/leave-node';
import { callerReportsUnsaved } from '@colanode/ui/lib/nodes';

interface ViewProps {
  view: LocalDatabaseViewNode;
}

export const View = ({ view: saved }: ViewProps) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useMemo(
    () =>
      saved.filters
        ? { ...saved, filters: readFilters(saved.filters, database.fields) }
        : saved,
    [saved, database.fields]
  );
  const navigate = useNavigate();
  const router = useRouter();
  const layout = getDatabaseViewLayout(view);

  const allFields: ViewField[] = database.fields
    .map((field) => {
      const viewField = view.fields?.[field.id];

      return {
        field,
        display: viewField?.display ?? getDefaultViewFieldDisplay(layout),
        index: viewField?.index ?? field.index,
        width: viewField?.width ?? getDefaultFieldWidth(field.type),
      };
    })
    .sort((a, b) => compareString(a.index, b.index));
  const fields = allFields.filter((field) => field.display);

  const filters = useMemo(
    () => Object.values(view.filters ?? {}),
    [view.filters]
  );
  const sorts = useMemo(() => Object.values(view.sorts ?? {}), [view.sorts]);

  const chosenRowsEnabled = view.recordIdsEnabled !== false;

  const [keyword, setKeyword] = useState('');
  const [isSearchBarOpened, setIsSearchBarOpened] = useState(false);
  const [isSortsOpened, setIsSortsOpened] = useState(false);
  const [isChosenRowsOpened, setChosenRowsOpened] = useState(false);
  const [openedFieldFilters, setOpenedFieldFilters] = useState<string[]>([]);
  // A new row stays in sight even if the view would leave it out, until the
  // person asks for other rows.
  const scope = JSON.stringify([keyword, filters, sorts, !!view.manualSort]);
  const [newRows, setNewRows] = useState({ scope, ids: [] as string[] });
  const newRowIds = newRows.scope === scope ? newRows.ids : [];
  const [namingRowId, setNamingRowId] = useState<string | null>(null);
  const addNewRow = (recordId: string) =>
    setNewRows((current) => ({
      scope,
      ids: [...(current.scope === scope ? current.ids : []), recordId],
    }));

  return (
    <DatabaseViewContext.Provider
      value={{
        id: view.id,
        name: view.name,
        avatar: view.avatar,
        layout,
        fields,
        allFields,
        filters,
        keyword,
        setKeyword,
        sorts,
        groupBy: view.groupBy,
        boardCardOrder: view.boardCardOrder,
        // Only a table can set its sorts aside for the saved order. The other
        // layouts have no such switch, so there a sort always counts.
        manualSort:
          view.manualSort && (layout === 'table' || sorts.length === 0),
        manualRowOrder: view.manualRowOrder,
        // Every row and count query reads this one value, so a selection that
        // is turned off is off in all layouts alike.
        recordIds: chosenRowsEnabled ? view.recordIds : undefined,
        // A guest sees the published rows and is not told how they were chosen.
        chosenRows: database.shared
          ? undefined
          : view.recordIds
            ? { ids: view.recordIds, enabled: chosenRowsEnabled, saved: true }
            : isChosenRowsOpened
              ? // Someone is about to pick the first row. Nothing is saved
                // yet, so closing the editor leaves the view as it was.
                { ids: [], enabled: false, saved: false }
              : undefined,
        isChosenRowsOpened,
        setChosenRowsOpened,
        rowsPerPage: view.rowsPerPage,
        nameWidth: view.nameWidth ?? getDefaultNameWidth(),
        isSearchBarOpened: isSearchBarOpened || openedFieldFilters.length > 0,
        isSortsOpened,
        isFieldFilterOpened: (fieldId: string) =>
          openedFieldFilters.includes(fieldId),
        initFieldFilter: (fieldId: string) => {
          if (!database.canEdit && !database.shared) return;
          workspace.collections.nodes.update(view.id, (draft) => {
            if (draft.type !== 'database_view') return;

            const existingFilter = Object.values(draft.filters ?? {}).find(
              (filter) => filter.type === 'field' && filter.fieldId === fieldId
            );
            if (existingFilter) {
              setOpenedFieldFilters((prev) =>
                prev.filter((id) => id !== existingFilter.id)
              );
              return;
            }

            if (fieldId !== SpecialId.Name) {
              const field = database.fields.find((f) => f.id === fieldId);
              if (!field) {
                return;
              }
            }

            const filter: DatabaseViewFilterAttributes = {
              id: fieldId,
              fieldId,
              type: 'field',
              ...getInitialFilter(fieldId, database.fields),
            };

            draft.filters = {
              ...draft.filters,
              [fieldId]: filter,
            };

            setIsSearchBarOpened(true);
            setOpenedFieldFilters((prev) => [...prev, fieldId]);
          });
        },
        initFieldSort: async (fieldId: string, direction: SortDirection) => {
          if (!database.canEdit || database.isLocked) {
            return;
          }

          const existingSort = Object.values(view.sorts ?? {}).find(
            (sort) => sort.fieldId === fieldId
          );
          if (
            existingSort &&
            existingSort.direction === direction &&
            !view.manualSort
          ) {
            return;
          }

          workspace.collections.nodes.update(view.id, (draft) => {
            if (draft.type !== 'database_view') return;

            const existingSort = Object.values(draft.sorts ?? {}).find(
              (sort) => sort.fieldId === fieldId
            );
            if (
              existingSort &&
              existingSort.direction === direction &&
              !draft.manualSort
            ) {
              return;
            }

            if (fieldId !== SpecialId.Name) {
              const field = database.fields.find((f) => f.id === fieldId);
              if (!field) {
                return;
              }
            }

            const sort: DatabaseViewSortAttributes = {
              id: existingSort?.id ?? fieldId,
              fieldId,
              direction,
            };

            draft.sorts = {
              ...draft.sorts,
              [sort.id]: sort,
            };
            if (draft.layout === 'table') draft.manualSort = false;
          });
        },
        openSearchBar: () => {
          setIsSearchBarOpened(true);
        },
        closeSearchBar: () => {
          setIsSearchBarOpened(false);
        },
        openSorts: () => {
          setIsSortsOpened(true);
        },
        closeSorts: () => {
          setIsSortsOpened(false);
        },
        openFieldFilter: (fieldId: string) => {
          setOpenedFieldFilters((prev) =>
            prev.includes(fieldId) ? prev : [...prev, fieldId]
          );
        },
        closeFieldFilter: (fieldId: string) => {
          setOpenedFieldFilters((prev) => prev.filter((id) => id !== fieldId));
        },
        newRowIds,
        addNewRow,
        namingRowId,
        endNaming: () => setNamingRowId(null),
        createRecord: async (
          filters?: DatabaseViewFilterAttributes[],
          { open = true }: { open?: boolean } = {}
        ) => {
          if (database.shared) return;
          const viewFilters = Object.values(view.filters ?? {}) ?? [];
          const extraFilters = filters ?? [];

          const allFilters = [...viewFilters, ...extraFilters];
          const fields = generateFieldValuesFromFilters(
            database.fields,
            allFilters,
            workspace.userId
          );

          const recordId = generateId(IdType.Record);
          const record: LocalRecordNode = {
            id: recordId,
            type: 'record',
            parentId: database.id,
            rootId: database.rootId,
            databaseId: database.id,
            name: '',
            fields,
            createdAt: new Date().toISOString(),
            createdBy: workspace.userId,
            updatedAt: null,
            updatedBy: null,
            localRevision: '0',
            serverRevision: '0',
          };

          const nodes = workspace.collections.nodes;
          const showInView = () => {
            // While the selection is off the new row is visible anyway, and
            // turning it on again must bring back the rows that were chosen.
            if (!view.recordIds || !chosenRowsEnabled) return;
            const transaction = nodes.update(
              view.id,
              { metadata: callerReportsUnsaved },
              (draft) => {
                if (draft.type === 'database_view' && draft.recordIds)
                  draft.recordIds = [...draft.recordIds, recordId];
              }
            );
            transaction.isPersisted.promise.catch(() => {
              toast.error('Could not add the new record to the chosen rows.');
            });
          };
          const persisted = nodes.insert(record).isPersisted.promise;
          if (!open) {
            // The name is typed in the row, so nothing is opened over it.
            const nameInRow = () => {
              addNewRow(recordId);
              setNamingRowId(recordId);
            };
            if (view.recordIds && chosenRowsEnabled) {
              // The table starts over when its chosen rows change. Wait for
              // that, or what has been typed by then is lost.
              persisted.then(
                () => {
                  showInView();
                  nameInRow();
                },
                () => {}
              );
            } else {
              nameInRow();
              persisted.catch(() => {});
            }
            return;
          }

          addNewRow(recordId);
          // A row that is not saved does not leave its empty window open.
          persisted.then(showInView, () =>
            leaveNode(router, workspace.userId, recordId)
          );

          navigate({
            from: '/workspace/$userId/$nodeId',
            to: 'modal/$modalNodeId',
            params: { modalNodeId: record.id },
          });
        },
      }}
    >
      <div className="w-full h-full group/database">
        {match(layout)
          .with('canvas', () => <CanvasView viewNode={view} />)
          .with('table', () => <TableView />)
          .with('board', () => <BoardView />)
          .with('calendar', () => <CalendarView />)
          .with('gallery', () => <GalleryView viewNode={view} />)
          .with('list', () => <ListView />)
          .with('timeline', () => <TimelineView viewNode={view} />)
          .exhaustive()}
      </div>
    </DatabaseViewContext.Provider>
  );
};
