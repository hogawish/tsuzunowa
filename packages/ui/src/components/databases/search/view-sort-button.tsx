import { ArrowDownAz } from 'lucide-react';

import { ViewSortAddPopover } from '@colanode/ui/components/databases/search/view-sort-add-popover';
import { ViewSortFields } from '@colanode/ui/components/databases/search/view-sorts';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';

export const ViewSortButton = () => {
  const view = useDatabaseView();

  if (view.layout === 'table') return <TableSortButton />;

  if (view.sorts.length > 0) {
    return (
      <button
        className="flex cursor-pointer items-center rounded-md p-1.5 hover:bg-accent"
        onClick={() => view.openSearchBar()}
      >
        <ArrowDownAz className="size-4" />
      </button>
    );
  }

  return (
    <ViewSortAddPopover>
      <button className="flex cursor-pointer items-center rounded-md p-1.5 hover:bg-accent">
        <ArrowDownAz className="size-4" />
      </button>
    </ViewSortAddPopover>
  );
};

const TableSortButton = () => {
  const { changeManualSort, ...view } = useDatabaseView();
  const manual = view.manualSort === true;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Sort"
          title={manual ? 'Manual order' : 'Sort'}
          className="flex cursor-pointer items-center gap-1 rounded-md p-1.5 hover:bg-accent"
        >
          <ArrowDownAz className="size-4" />
          {manual && <span className="text-xs">Manual order</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent className="flex w-80 flex-col gap-2 p-2">
        <div role="group" aria-label="Sort mode" className="flex gap-2">
          <Button
            type="button"
            size="sm"
            variant={manual ? 'outline' : 'secondary'}
            aria-pressed={!manual}
            onClick={() => changeManualSort(false)}
          >
            Sort by property
          </Button>
          <Button
            type="button"
            size="sm"
            variant={manual ? 'secondary' : 'outline'}
            aria-pressed={manual}
            onClick={() => changeManualSort(true)}
          >
            Manual order
          </Button>
        </div>
        {!manual && <ViewSortFields />}
      </PopoverContent>
    </Popover>
  );
};
