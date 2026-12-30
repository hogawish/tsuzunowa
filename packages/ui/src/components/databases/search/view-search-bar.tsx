import { Fragment } from 'react';

import { ViewCalculating } from '@colanode/ui/components/databases/search/view-calculating';
import { ViewChosenRows } from '@colanode/ui/components/databases/search/view-chosen-rows';
import { ViewFilters } from '@colanode/ui/components/databases/search/view-filters';
import { ViewPersonalChanges } from '@colanode/ui/components/databases/search/view-personal-changes';
import { ViewSorts } from '@colanode/ui/components/databases/search/view-sorts';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';

export const ViewSearchBar = () => (
  <>
    <ViewSearchTools />
    <ViewCalculating />
  </>
);

const ViewSearchTools = () => {
  const view = useDatabaseView();

  // Rows left out by a selection look like missing data, so the selection is
  // shown even while the filters are folded away. What someone changed for
  // themselves is shown in full: it is why they see other rows than the rest.
  const isPersonal = view.personal?.isChanged || view.personal?.isApplying;
  if (!view.isSearchBarOpened && !isPersonal) {
    return view.chosenRows ? (
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <ViewChosenRows />
      </div>
    ) : null;
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {!view.manualSort && view.sorts.length > 0 && (
        <Fragment>
          <ViewSorts />
          <Separator orientation="vertical" className="mx-1 h-4" />
        </Fragment>
      )}
      {view.chosenRows && <ViewChosenRows />}
      <ViewFilters />
      <ViewPersonalChanges />
    </div>
  );
};
