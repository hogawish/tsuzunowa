import { ViewCreateButton } from '@colanode/ui/components/databases/view-create-button';
import { ViewTab } from '@colanode/ui/components/databases/view-tab';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseViews } from '@colanode/ui/contexts/database-views';

export const ViewTabs = () => {
  const database = useDatabase();
  const databaseViews = useDatabaseViews();

  return (
    // A view keeps its tab however many there are, so this row has to be
    // allowed to shrink and to scroll through itself. Without that it pushes
    // the row wider than the page, taking the settings and filter controls out
    // of reach, or it squeezes each tab until its name reads downwards.
    <div className="database-view-tabs flex min-w-0 flex-row items-center gap-3 overflow-x-auto">
      {databaseViews.views.map((view) => (
        <ViewTab
          key={view.id}
          view={view}
          isActive={view.id === databaseViews.activeViewId}
          onClick={() => databaseViews.onActiveViewChange(view.id)}
        />
      ))}
      {database.canEdit && !database.isLocked && <ViewCreateButton />}
    </div>
  );
};
