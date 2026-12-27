import { Hourglass } from 'lucide-react';

import { getRollupSource, type RollupFieldAttributes } from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useRecord } from '@colanode/ui/contexts/record';
import { useRollup } from '@colanode/ui/contexts/rollups';
import { useServerConnection } from '@colanode/ui/hooks/use-server-connection';

/** Says that a result does not take every change into account yet. */
const Calculating = ({ value }: { value: number | null }) => {
  const isOffline = useServerConnection() === 'disconnected';
  const label = isOffline ? 'Updates when online' : 'Calculating';
  return (
    <span
      className="flex min-w-0 items-center gap-1 text-muted-foreground"
      title={
        (value === null ? '' : `${value} is the result before a change. `) +
        (isOffline
          ? 'The server calculates the new one once this device is connected.'
          : 'The server is calculating the new one.')
      }
    >
      {value !== null && <span className="truncate italic">{value}</span>}
      <Hourglass aria-hidden className="size-3 shrink-0" />
      <span className="truncate text-xs">{label}</span>
    </span>
  );
};

export const RecordRollupValue = ({
  field,
}: {
  field: RollupFieldAttributes;
}) => {
  const database = useDatabase();
  const record = useRecord();
  const rollup = useRollup(record.id, field.id);
  const isUnavailable = rollup.state === 'unavailable';
  const isSetUp =
    getRollupSource(
      field,
      Object.fromEntries(database.fields.map((item) => [item.id, item]))
    ) !== null;

  if (isUnavailable || !isSetUp)
    return (
      <div
        className="flex h-full w-full items-center text-sm text-muted-foreground"
        data-field={field.id}
        title={
          isUnavailable
            ? 'You cannot see the related rows, or the number field was removed.'
            : 'Choose a relation and a calculation in the field settings.'
        }
      >
        <span className="truncate">
          {isUnavailable ? 'Not available' : 'Not set up'}
        </span>
      </div>
    );
  return (
    <div
      className="flex h-full w-full items-center text-sm"
      data-field={field.id}
    >
      {rollup.state === 'ready' &&
        (rollup.isCalculating ? (
          <Calculating value={rollup.value} />
        ) : (
          <span className="truncate">{rollup.value?.toString()}</span>
        ))}
    </div>
  );
};
