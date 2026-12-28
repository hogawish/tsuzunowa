import {
  eq,
  inArray,
  useLiveQuery as useRows,
  type Ref,
} from '@tanstack/react-db';
import { useMemo } from 'react';

import type { RecordFieldValueCountQueryInput } from '@colanode/client/queries';
import type { LocalRecordNode } from '@colanode/client/types';
import type {
  DatabaseViewFilterAttributes,
  FieldAttributes,
} from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';
import {
  buildFiltersExpression,
  matchesRecordName,
} from '@colanode/ui/hooks/use-records-query';
import { useRefreshedQuery } from '@colanode/ui/hooks/use-refreshed-query';
import {
  changesDatabaseRows,
  findRollups,
  getRollupDatabaseIds,
} from '@colanode/ui/lib/rollups';

export function useRecordCounts(
  field: FieldAttributes,
  filters: DatabaseViewFilterAttributes[]
) {
  const workspace = useWorkspace();
  const database = useDatabase();
  const { keyword, recordIds } = useDatabaseView();
  const input: RecordFieldValueCountQueryInput = {
    type: 'record.field.value.count',
    userId: workspace.userId,
    databaseId: database.id,
    fieldId: field.id,
    filters,
    keyword,
    recordIds,
  };
  // A subscribed count is taken again for every changed row. With a rollup in
  // the filters it also depends on the rows of other databases, so it is taken
  // at intervals instead.
  const rollups = findRollups(database.fields, filters);
  const filtersRollup = !database.shared && rollups.length > 0;
  const subscribed = useLiveQuery(input, {
    enabled: !database.shared && !filtersRollup,
  });
  const refreshed = useRefreshedQuery(
    filtersRollup ? input : undefined,
    JSON.stringify([input, database.fields]),
    (event) =>
      changesDatabaseRows(event, [
        database.id,
        ...getRollupDatabaseIds(rollups, database.fields),
      ])
  );
  const remote = filtersRollup ? refreshed : subscribed;
  // The page-share collection is the entire authorized snapshot. Never fetch
  // counts from the guest's private workspace, even when the IDs coincide.
  const local = useRows(
    (q) => {
      if (!database.shared) return;
      const fields = Object.fromEntries(database.fields.map((f) => [f.id, f]));
      let query = q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'record'))
        .where(({ nodes }) =>
          eq((nodes as unknown as LocalRecordNode).databaseId, database.id)
        )
        .where(
          ({ nodes }) =>
            buildFiltersExpression(
              filters,
              fields,
              workspace.userId,
              nodes as unknown as Ref<LocalRecordNode>
            ) ?? eq(1, 1)
        );
      if (recordIds)
        query = query.where(({ nodes }) =>
          recordIds.length
            ? inArray(nodes.id, [...recordIds])
            : eq(nodes.id, '')
        );
      return query;
    },
    [
      database.shared,
      database.id,
      workspace.collections.nodes,
      workspace.userId,
      JSON.stringify([filters, recordIds, database.fields]),
    ]
  );
  const data = useMemo(() => {
    if (!database.shared) return;
    const counts = new Map<string, number>();
    let noValueCount = 0;
    const matches = keyword ? matchesRecordName(keyword) : undefined;
    for (const node of local.data ?? []) {
      const row = node as LocalRecordNode;
      if (matches && !matches(row)) continue;
      const value =
        field.type === 'created_by'
          ? row.createdBy
          : field.type === 'created_at'
            ? row.createdAt
            : field.type === 'updated_at'
              ? row.updatedAt
              : row.fields[field.id]?.value;
      const values = Array.isArray(value)
        ? value
        : value == null
          ? []
          : [value];
      if (!values.length) noValueCount++;
      for (const item of values) {
        const key = String(item);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return {
      values: Array.from(counts, ([value, count]) => ({ value, count })).sort(
        (a, b) => b.count - a.count || a.value.localeCompare(b.value)
      ),
      noValueCount,
    };
  }, [database.shared, local.data, keyword, field.id, field.type]);
  return database.shared
    ? {
        data,
        isPending: !local.isReady,
        isError: local.isError,
        isFetching: false,
      }
    : remote;
}
