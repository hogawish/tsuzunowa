import { ViewFieldSettings } from '@colanode/ui/components/databases/view-field-settings';
import { ViewSettings } from '@colanode/ui/components/databases/view-settings';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const TableViewSettings = () => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();

  return (
    <ViewSettings>
      <label className="flex items-center gap-2 p-0.5 text-sm">
        <Checkbox
          checked={!!view.wrapCells}
          disabled={!database.canEdit || database.isLocked}
          onCheckedChange={(checked) =>
            workspace.collections.nodes.update(view.id, (draft) => {
              if (draft.type !== 'database_view') return;
              draft.wrapCells = checked === true;
            })
          }
        />
        Wrap long text
      </label>
      <Separator />
      <ViewFieldSettings />
    </ViewSettings>
  );
};
