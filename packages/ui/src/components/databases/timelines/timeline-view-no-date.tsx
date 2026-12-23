import type { DateFieldAttributes } from '@colanode/core';
import { FieldCreatePopover } from '@colanode/ui/components/databases/fields/field-create-popover';
import { FieldSelect } from '@colanode/ui/components/databases/fields/field-select';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const TimelineViewNoDate = ({
  dateFields,
}: {
  dateFields: DateFieldAttributes[];
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();

  const setStart = (fieldId: string) => {
    workspace.collections.nodes.update(view.id, (draft) => {
      if (draft.type !== 'database_view') return;
      draft.timeline = { ...draft.timeline, startFieldId: fieldId };
    });
  };

  return (
    <div className="flex w-full flex-col items-center gap-4 pt-20 text-sm">
      {!database.canEdit || database.isLocked ? (
        <p>This timeline has no start date field yet.</p>
      ) : dateFields.length > 0 ? (
        <>
          <p>Please select the date field each bar starts on.</p>
          <div className="w-90 max-w-full">
            <FieldSelect fields={dateFields} value={null} onChange={setStart} />
          </div>
        </>
      ) : (
        <>
          <p>A timeline needs a date field. Please create one.</p>
          <FieldCreatePopover
            button={
              <Button variant="outline" size="sm">
                Add field
              </Button>
            }
            types={['date']}
            onSuccess={setStart}
          />
        </>
      )}
    </div>
  );
};
