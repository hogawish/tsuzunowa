import { CircleDashed } from 'lucide-react';

import {
  DatabaseViewFilterAttributes,
  MultiSelectFieldAttributes,
  SelectOptionAttributes,
} from '@colanode/core';
import { BoardViewColumn } from '@colanode/ui/components/databases/boards/board-view-column';
import { DatabaseExportStatus } from '@colanode/ui/components/databases/database-export-status';
import { SelectOptionBadge } from '@colanode/ui/components/databases/fields/select-option-badge';
import { RecordCount } from '@colanode/ui/components/databases/record-count';
import { BoardViewContext } from '@colanode/ui/contexts/board-view';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useRecordCounts } from '@colanode/ui/hooks/use-record-counts';
import {
  getOrderedSelectOptions,
  getSelectOptionLightColorClass,
} from '@colanode/ui/lib/databases';

interface BoardViewColumnsMultiSelectProps {
  field: MultiSelectFieldAttributes;
}

export const BoardViewColumnsMultiSelect = ({
  field,
}: BoardViewColumnsMultiSelectProps) => {
  const view = useDatabaseView();

  const selectOptionCountQuery = useRecordCounts(field, view.filters);

  const selectOptions = getOrderedSelectOptions(field);
  const noValueFilter: DatabaseViewFilterAttributes = {
    id: '1',
    type: 'field',
    fieldId: field.id,
    operator: 'is_empty',
  };

  const selectOptionCount = selectOptionCountQuery.data?.values ?? [];
  const noValueCount = selectOptionCountQuery.data?.noValueCount ?? 0;

  const noValueDraggingClass = getSelectOptionLightColorClass('gray');

  return (
    <>
      <DatabaseExportStatus query={selectOptionCountQuery} />
      {selectOptions.map((option) => {
        const filter: DatabaseViewFilterAttributes = {
          id: '1',
          type: 'field',
          fieldId: field.id,
          operator: 'is_in',
          value: [option.id],
        };

        const draggingClass = getSelectOptionLightColorClass(
          option.color ?? 'gray'
        );

        const count =
          selectOptionCount.find((count) => count.value === option.id)?.count ??
          0;

        return (
          <BoardViewContext.Provider
            key={option.id}
            value={{
              field,
              filter,
              columnValue: option.id,
              dragOverClass: draggingClass,
              header: (
                <BoardViewColumnMultiSelectHeader
                  field={field}
                  option={option}
                  count={count}
                />
              ),
            }}
          >
            <BoardViewColumn />
          </BoardViewContext.Provider>
        );
      })}
      <BoardViewContext.Provider
        value={{
          field,
          filter: noValueFilter,
          columnValue: null,
          header: (
            <BoardViewColumnMultiSelectHeader
              field={field}
              option={null}
              count={noValueCount}
            />
          ),
          dragOverClass: noValueDraggingClass,
        }}
      >
        <BoardViewColumn />
      </BoardViewContext.Provider>
    </>
  );
};

interface BoardViewColumnMultiSelectHeaderProps {
  field: MultiSelectFieldAttributes;
  option: SelectOptionAttributes | null;
  count: number;
}

const BoardViewColumnMultiSelectHeader = ({
  field,
  option,
  count,
}: BoardViewColumnMultiSelectHeaderProps) => {
  if (!option) {
    return (
      <div className="flex flex-row gap-2 items-center">
        <CircleDashed className="size-5" />
        <p className="text-muted-foreground">No {field.name}</p>
        <p className="text-muted-foreground text-sm ml-1">
          <RecordCount count={count} />
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-row gap-2 items-center">
      <SelectOptionBadge name={option.name} color={option.color} />
      <p className="text-muted-foreground text-sm ml-1">
        <RecordCount count={count} />
      </p>
    </div>
  );
};
