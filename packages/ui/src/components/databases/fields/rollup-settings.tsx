import { eq, useLiveQuery } from '@tanstack/react-db';
import { Fragment } from 'react';

import {
  compareString,
  getRollupSource,
  rollupAggregations,
  type FieldAttributes,
  type RelationFieldAttributes,
  type RollupAggregation,
  type RollupFieldAttributes,
} from '@colanode/core';
import { Field, FieldLabel } from '@colanode/ui/components/ui/field';
import { useArchives } from '@colanode/ui/contexts/archives';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useFilesAhead } from '@colanode/ui/hooks/use-files-ahead';
import { useIsArchived } from '@colanode/ui/hooks/use-is-archived';
import { rollupAggregationNames } from '@colanode/ui/lib/rollups';

export type RollupSettingsValue = Pick<
  RollupFieldAttributes,
  'relationFieldId' | 'targetFieldId' | 'aggregation'
>;

/** Whether these settings are complete enough to save. */
export const isRollupComplete = (
  value: RollupSettingsValue,
  fields: readonly FieldAttributes[]
) =>
  getRollupSource(
    { id: '', type: 'rollup', name: '', index: '', ...value },
    Object.fromEntries(fields.map((field) => [field.id, field]))
  ) !== null;

const useRelatedDatabase = (databaseId: string | null | undefined) => {
  const workspace = useWorkspace();
  const query = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.id, databaseId ?? ''))
        .findOne(),
    [workspace.userId, databaseId]
  );
  const target = query.data?.type === 'database' ? query.data : null;
  // One that is not on this device may be inside something archived.
  const archives = useArchives();
  const isAsked =
    !!databaseId && !target && !query.isLoading && archives.size > 0;
  const asked = useFilesAhead(
    workspace.userId,
    'node',
    databaseId ?? '',
    isAsked
  );
  return {
    target,
    isLoading: query.isLoading || (isAsked && asked === 'asking'),
    isArchived: useIsArchived(target?.id),
  };
};

const nameRelation = (name: string, isArchived: boolean) =>
  isArchived ? `${name} (archived)` : name;

const RelationOption = ({ field }: { field: RelationFieldAttributes }) => {
  const { isArchived } = useRelatedDatabase(field.databaseId);
  return (
    <option value={field.id}>{nameRelation(field.name, isArchived)}</option>
  );
};

/** The settings in words, for everybody who sees the results. */
export const RollupSummary = ({ field }: { field: RollupFieldAttributes }) => {
  const database = useDatabase();
  const source = getRollupSource(
    field,
    Object.fromEntries(database.fields.map((item) => [item.id, item]))
  );
  const { target, isArchived } = useRelatedDatabase(source?.databaseId);
  if (!source)
    return (
      <p className="text-sm text-muted-foreground">
        This field is not set up, or you cannot see the rows it reads.
      </p>
    );
  const relation = database.fields.find(
    ({ id }) => id === source.relationFieldId
  );
  const rows: [string, string][] = [
    ['Relation', nameRelation(relation?.name ?? '', isArchived)],
    ['Calculation', rollupAggregationNames[source.aggregation]],
  ];
  if (source.targetFieldId)
    rows.push([
      'Number field',
      target?.fields[source.targetFieldId]?.name ??
        'A field of the related database',
    ]);
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
      {rows.map(([name, text]) => (
        <Fragment key={name}>
          <dt className="text-muted-foreground">{name}</dt>
          <dd>{text}</dd>
        </Fragment>
      ))}
    </dl>
  );
};

const selectClassName =
  'h-9 w-full rounded-md border border-input bg-background px-2 text-sm';

export const RollupSettings = ({
  value,
  onChange,
}: {
  value: RollupSettingsValue;
  onChange: (value: RollupSettingsValue) => void;
}) => {
  const database = useDatabase();
  const relations = database.fields
    .filter((field) => field.type === 'relation')
    .sort((a, b) => compareString(a.index, b.index));
  const relation = relations.find(({ id }) => id === value.relationFieldId);
  const { target, isLoading } = useRelatedDatabase(relation?.databaseId);
  const numbers = Object.values(target?.fields ?? {})
    .filter((field) => field.type === 'number')
    .sort((a, b) => compareString(a.index, b.index));

  if (relations.length === 0)
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        A rollup reads the rows that a relation field points to. Add a relation
        field first.
      </p>
    );

  const isElsewhere = !!target && target.rootId !== database.rootId;
  const counts = value.aggregation === 'count';
  return (
    <>
      <Field>
        <FieldLabel htmlFor="rollup-relation">Relation</FieldLabel>
        <select
          id="rollup-relation"
          className={selectClassName}
          value={relation?.id ?? ''}
          onChange={(event) =>
            onChange({
              ...value,
              relationFieldId: event.target.value,
              targetFieldId: null,
            })
          }
        >
          <option value="" disabled>
            Select a relation field
          </option>
          {relations.map((field) => (
            <RelationOption key={field.id} field={field} />
          ))}
        </select>
        {isElsewhere && (
          <p role="alert" className="text-sm text-destructive">
            This relation points to a database in another space. A rollup reads
            only databases in the same space.
          </p>
        )}
        {relation && !target && !isLoading && (
          <p role="alert" className="text-sm text-destructive">
            The related database is not available.
          </p>
        )}
      </Field>
      <Field>
        <FieldLabel htmlFor="rollup-aggregation">Calculation</FieldLabel>
        <select
          id="rollup-aggregation"
          className={selectClassName}
          value={value.aggregation ?? ''}
          onChange={(event) =>
            onChange({ ...value, aggregation: event.target.value })
          }
        >
          {rollupAggregations.map((aggregation: RollupAggregation) => (
            <option key={aggregation} value={aggregation}>
              {rollupAggregationNames[aggregation]}
            </option>
          ))}
        </select>
      </Field>
      {!counts && relation && target && !isElsewhere && (
        <Field>
          <FieldLabel htmlFor="rollup-target">Number field</FieldLabel>
          {numbers.length === 0 ? (
            <p role="alert" className="text-sm text-muted-foreground">
              The related database has no number field.
            </p>
          ) : (
            <select
              id="rollup-target"
              className={selectClassName}
              value={
                numbers.some(({ id }) => id === value.targetFieldId)
                  ? value.targetFieldId!
                  : ''
              }
              onChange={(event) =>
                onChange({ ...value, targetFieldId: event.target.value })
              }
            >
              <option value="" disabled>
                Select a number field
              </option>
              {numbers.map((field) => (
                <option key={field.id} value={field.id}>
                  {field.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
    </>
  );
};
