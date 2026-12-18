import { BoardGroupingSettings } from '@colanode/ui/components/databases/boards/board-grouping-settings';
import { ViewFieldSettings } from '@colanode/ui/components/databases/view-field-settings';
import { ViewSettings } from '@colanode/ui/components/databases/view-settings';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useDatabase } from '@colanode/ui/contexts/database';

export const BoardViewSettings = () => {
  const database = useDatabase();

  return (
    <ViewSettings className="max-h-[75vh] overflow-y-auto">
      {database.canEdit && !database.isLocked && (
        <>
          <BoardGroupingSettings />
          <Separator />
        </>
      )}
      <ViewFieldSettings />
    </ViewSettings>
  );
};
