import { Hourglass } from 'lucide-react';

import {
  getFormulaType,
  getRollupSource,
  isErrorValue,
  isFormula,
  type CalculatedValue,
  type RollupFieldAttributes,
} from '@colanode/core';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useRecord } from '@colanode/ui/contexts/record';
import { useRollup } from '@colanode/ui/contexts/rollups';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useServerConnection } from '@colanode/ui/hooks/use-server-connection';
import { showResult } from '@colanode/ui/lib/rollups';
import { cn } from '@colanode/ui/lib/utils';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

/** Says that a result does not take every change into account yet. */
const Calculating = ({ text }: { text: string }) => {
  const isOffline = useServerConnection() === 'disconnected';
  const label = isOffline ? 'Updates when online' : 'Calculating';
  return (
    <span
      className="flex min-w-0 items-center gap-1 text-muted-foreground"
      title={
        (text && `${text} is the result before a change. `) +
        (isOffline
          ? 'The server calculates the new one once this device is connected.'
          : 'The server is calculating the new one.')
      }
    >
      {text && <span className="truncate italic">{text}</span>}
      <Hourglass aria-hidden className="size-3 shrink-0" />
      <span className="truncate text-xs">{label}</span>
    </span>
  );
};

const Result = ({
  field,
  value,
  wrap,
}: {
  field: RollupFieldAttributes;
  value: CalculatedValue;
  wrap?: boolean;
}) => {
  const isError = isErrorValue(value);
  if (isFormula(field) && getFormulaType(field) === 'boolean' && !isError)
    return <Checkbox checked={value === true} disabled />;
  const text = showResult(field, value);
  return (
    <span
      className={cn(
        wrap ? 'break-words whitespace-pre-wrap' : 'truncate',
        isError && 'text-destructive'
      )}
      title={isError ? text : undefined}
    >
      {text}
    </span>
  );
};

export const RecordRollupValue = ({
  field,
  wrap,
}: {
  field: RollupFieldAttributes;
  wrap?: boolean;
}) => {
  const database = useDatabase();
  const record = useRecord();
  const rollup = useRollup(record.id, field.id);
  const hasServer = useHasServer();
  const isUnavailable = !hasServer || rollup.state === 'unavailable';
  const isSetUp =
    isFormula(field) ||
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
          !hasServer
            ? `Only a server calculates this column. In a ${deviceWorkspace.inText} it stays empty.`
            : !isUnavailable
              ? 'Choose a relation and a calculation in the field settings.'
              : isFormula(field)
                ? 'The formula uses a rollup that is not set up, or whose rows you cannot see.'
                : 'You cannot see the related rows, or the number field was removed.'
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
          <Calculating text={showResult(field, rollup.value)} />
        ) : (
          <Result field={field} value={rollup.value} wrap={wrap} />
        ))}
    </div>
  );
};
