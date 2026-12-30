import { useEffect, useState, type ReactNode } from 'react';

import {
  convertibleFieldTypes,
  isConvertibleFieldType,
  type ConvertibleFieldType,
  type FieldAttributes,
  type FieldChangePreview,
  type FieldChangeStatus,
} from '@colanode/core';
import { FieldTypeSelect } from '@colanode/ui/components/databases/fields/field-type-select';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@colanode/ui/components/ui/alert-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  cancelFieldChange,
  previewFieldChange,
  readFieldChange,
  startFieldChange,
  watchFieldChange,
} from '@colanode/ui/lib/field-change';
import { fieldTypeName } from '@colanode/ui/lib/field-types';

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : 'Could not change this column.';

const count = (amount: number, one: string, many: string) =>
  `${amount.toLocaleString()} ${amount === 1 ? one : many}`;

const lossText = {
  filter: 'a filter stops working',
  group: 'the board has no columns to group by',
  calendar: 'the calendar has no date to show',
  timeline: 'the timeline has no date to show',
};

const formulaText = ({
  errors,
  changed,
  stops,
}: FieldChangePreview['formulas'][number]) => {
  if (stops) return 'can no longer be calculated';
  const parts = [
    errors > 0 && `an error in ${count(errors, 'row', 'rows')}`,
    changed > 0 && `another result in ${count(changed, 'row', 'rows')}`,
  ].filter(Boolean);
  return parts.length
    ? `will show ${parts.join(' and ')}`
    : 'uses this column and keeps its results';
};

const Preview = ({
  preview,
  type,
}: {
  preview: FieldChangePreview;
  type: ConvertibleFieldType;
}) => {
  const { converted, unconverted, empty, samples, options } = preview;
  const effects: ReactNode[] = [];
  if (options.added > 0)
    effects.push(`${count(options.added, 'option', 'options')} will be added.`);
  for (const view of preview.views)
    effects.push(
      `In the view “${view.name}”, ${view.lost.map((loss) => lossText[loss]).join(', and ')}.`
    );
  if (preview.rollups.length > 0)
    effects.push(
      `These columns can no longer add it up: ${preview.rollups.join(', ')}.`
    );
  for (const formula of preview.formulas)
    effects.push(`The formula “${formula.name}” ${formulaText(formula)}.`);
  if (preview.notionSync)
    effects.push(
      'The sync with Notion stops for this database until it is set up again.'
    );

  return (
    <div className="flex flex-col gap-3 text-sm">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-right tabular-nums">
          {converted.toLocaleString()}
        </dt>
        <dd>{converted === 1 ? 'value' : 'values'} can be converted</dd>
        <dt className="text-right tabular-nums">
          {unconverted.toLocaleString()}
        </dt>
        <dd>{unconverted === 1 ? 'value' : 'values'} cannot</dd>
        <dt className="text-right tabular-nums text-muted-foreground">
          {empty.toLocaleString()}
        </dt>
        <dd className="text-muted-foreground">
          {empty === 1 ? 'row is' : 'rows are'} empty
        </dd>
      </dl>
      {unconverted > 0 && (
        <div className="flex flex-col gap-1 rounded-md border p-2">
          <p>
            {fieldTypeName(type)} cannot hold these. The original text stays in
            the cell, marked as not converted, until somebody replaces it.
          </p>
          <ul className="flex flex-col gap-0.5 text-muted-foreground">
            {samples.map((sample, index) => (
              <li key={index} className="truncate">
                {sample.text}
                <span className="opacity-60">
                  {' '}
                  · {sample.name || 'Unnamed'}
                </span>
              </li>
            ))}
            {unconverted > samples.length && (
              <li>
                and {(unconverted - samples.length).toLocaleString()} more
              </li>
            )}
          </ul>
        </div>
      )}
      {effects.length > 0 && (
        <ul className="flex list-disc flex-col gap-1 pl-4">
          {effects.map((effect, index) => (
            <li key={index}>{effect}</li>
          ))}
        </ul>
      )}
      <p className="text-muted-foreground">
        Changing it back brings the original values back.
      </p>
    </div>
  );
};

export const FieldTypeDialog = ({
  field,
  onClose,
}: {
  field: FieldAttributes;
  onClose: () => void;
}) => {
  const { userId, collections } = useWorkspace();
  const database = useDatabase();
  const [type, setType] = useState<ConvertibleFieldType>();
  const [preview, setPreview] = useState<FieldChangePreview>();
  // Somebody else, or this person before a reload, may have started one.
  const [running, setRunning] = useState<FieldChangeStatus | null>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let left = false;
    readFieldChange(userId, database.id).then(
      (status) =>
        !left && setRunning(status.phase === 'running' ? status : null),
      (cause) => {
        if (left) return;
        setRunning(null);
        setError(messageOf(cause));
      }
    );
    return () => {
      left = true;
    };
  }, [userId, database.id]);

  const change = (next: ConvertibleFieldType) => ({
    databaseId: database.id,
    fieldId: field.id,
    type: next,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  useEffect(() => {
    if (!type) return;
    let left = false;
    setPreview(undefined);
    setError(undefined);
    previewFieldChange(userId, change(type)).then(
      (value) => !left && setPreview(value),
      (cause) => !left && setError(messageOf(cause))
    );
    return () => {
      left = true;
    };
  }, [userId, database.id, field.id, type]);

  const { nodes } = collections;
  const hasArrived = (fieldId: string) => () => {
    const node = nodes.get(database.id);
    return node?.type !== 'database' || !(fieldId in node.fields);
  };

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      onClose();
    } catch (cause) {
      setError(messageOf(cause));
      setBusy(false);
    }
  };

  const tooMany =
    !!preview &&
    preview.options.added > 0 &&
    preview.options.total > preview.options.max;
  const runningName =
    database.fields.find(({ id }) => id === running?.fieldId)?.name ??
    'A column';

  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Change the type of “{field.name}”</AlertDialogTitle>
          <AlertDialogDescription>
            The column stays as it is for everyone until all rows are ready.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {running ? (
          <p role="status" className="text-sm">
            “{runningName}” is being changed to{' '}
            {running.type && fieldTypeName(running.type)}:{' '}
            {running.processed.toLocaleString()} of{' '}
            {running.total.toLocaleString()} rows. Another change can start when
            it is done.
          </p>
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <FieldTypeSelect
              value={type ?? null}
              types={convertibleFieldTypes.filter(
                (option) => option !== field.type
              )}
              onChange={(next) => {
                if (next !== 'formula' && isConvertibleFieldType(next))
                  setType(next);
              }}
            />
            {type && !preview && !error && (
              <p role="status" className="text-sm text-muted-foreground">
                Checking the values…
              </p>
            )}
            {type && preview && <Preview preview={preview} type={type} />}
            {tooMany && (
              <p role="alert" className="text-sm text-destructive">
                This would make {preview.options.total.toLocaleString()}{' '}
                options. A select can have up to{' '}
                {preview.options.max.toLocaleString()}.
              </p>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            {running ? 'Close' : 'Cancel'}
          </AlertDialogCancel>
          {running ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const status = await cancelFieldChange(userId, database.id);
                  void watchFieldChange(
                    userId,
                    database.id,
                    runningName,
                    status,
                    hasArrived(running.fieldId ?? '')
                  );
                })
              }
            >
              Stop the change
            </Button>
          ) : (
            <Button
              disabled={busy || !type || !preview || tooMany || !!error}
              onClick={() =>
                type &&
                void run(() =>
                  startFieldChange(
                    userId,
                    field.name,
                    change(type),
                    hasArrived(field.id)
                  )
                )
              }
            >
              Change type
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
