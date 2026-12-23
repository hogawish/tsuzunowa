import type {
  DatabaseTimelineAttributes,
  DatabaseTimelineScale,
  DateFieldAttributes,
} from '@colanode/core';
import { ViewFieldSettings } from '@colanode/ui/components/databases/view-field-settings';
import { ViewSettings } from '@colanode/ui/components/databases/view-settings';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { boardGroupFields } from '@colanode/ui/lib/board-drag';
import { TIMELINE_SCALES } from '@colanode/ui/lib/timeline';

type Option = { id: string; name: string };

const Choice = ({
  label,
  value,
  options,
  none,
  onChange,
}: {
  label: string;
  value: string | null | undefined;
  options: Option[];
  none?: string;
  onChange: (value: string | null) => void;
}) => (
  <label className="flex flex-col gap-1">
    {label}
    <select
      className="rounded-md border bg-background p-1"
      value={options.some(({ id }) => id === value) ? value! : ''}
      onChange={(event) => onChange(event.target.value || null)}
    >
      {/* A field that was deleted reads as nothing chosen. */}
      <option value="" disabled={!none}>
        {none ?? 'Select field...'}
      </option>
      {options.map(({ id, name }) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  </label>
);

export const TimelineViewSettings = ({
  timeline,
  dateFields,
}: {
  timeline: DatabaseTimelineAttributes;
  dateFields: DateFieldAttributes[];
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();

  const update = (changes: Partial<DatabaseTimelineAttributes>) => {
    workspace.collections.nodes.update(view.id, (draft) => {
      if (draft.type !== 'database_view') return;
      draft.timeline = { ...draft.timeline, ...changes };
    });
  };

  return (
    <ViewSettings className="max-h-[75vh] overflow-y-auto">
      {database.canEdit && !database.isLocked && (
        <>
          <div className="flex flex-col gap-2 p-1 text-sm">
            <Choice
              label="Start date"
              value={timeline.startFieldId}
              options={dateFields}
              onChange={(startFieldId) => update({ startFieldId })}
            />
            <Choice
              label="End date"
              value={timeline.endFieldId}
              options={dateFields.filter(
                ({ id }) => id !== timeline.startFieldId
              )}
              none="None (one-day bars)"
              onChange={(endFieldId) => update({ endFieldId })}
            />
            <Choice
              label="Group by"
              value={view.groupBy}
              options={database.fields.filter(({ type }) =>
                boardGroupFields.includes(type)
              )}
              none="None"
              onChange={(groupBy) =>
                workspace.collections.nodes.update(view.id, (draft) => {
                  if (draft.type === 'database_view') draft.groupBy = groupBy;
                })
              }
            />
            <Choice
              label="Opens at"
              value={timeline.scale ?? 'week'}
              options={Object.entries(TIMELINE_SCALES).map(
                ([id, { label }]) => ({ id, name: label })
              )}
              onChange={(scale) =>
                update({ scale: scale as DatabaseTimelineScale })
              }
            />
          </div>
          <Separator />
        </>
      )}
      <ViewFieldSettings />
    </ViewSettings>
  );
};
