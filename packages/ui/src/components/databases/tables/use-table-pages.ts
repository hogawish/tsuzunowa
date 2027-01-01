import { Query, eq, type Ref } from '@tanstack/react-db';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { LocalRecordNode } from '@colanode/client/types';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useCurrentRows } from '@colanode/ui/hooks/use-current-rows';
import {
  buildFiltersExpression,
  type useRecordsQuery,
} from '@colanode/ui/hooks/use-records-query';
import { useRefreshedQuery } from '@colanode/ui/hooks/use-refreshed-query';
import {
  changesDatabaseRows,
  findRollups,
  getRollupDatabaseIds,
} from '@colanode/ui/lib/rollups';

import { pageDelta, tableSlots } from './table-pages';

const empty: LocalRecordNode[] = [];
type Page = {
  slots: ReturnType<typeof tableSlots>;
  end: number;
  rows: LocalRecordNode[];
};

// Only expanded workspace tables need an index. Page shares must stay on
// their authorized in-memory collection, even when the viewer is signed in.
export function useTablePages(
  first: ReturnType<typeof useRecordsQuery>,
  saved: readonly string[],
  shown: number,
  expand: () => void,
  enabled: boolean
) {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const nodes = workspace.collections?.nodes;
  const fields = database.fields ?? [];
  const key = JSON.stringify([
    workspace.userId,
    database.id,
    fields,
    view.filters,
    view.sorts,
    view.keyword,
    view.recordIds,
    view.manualRowOrder,
  ]);
  const input = useMemo(() => {
    if (!enabled) return;
    let predicate = eq(1, 1);
    new Query().from({ nodes }).where(({ nodes }) => {
      predicate =
        buildFiltersExpression(
          view.filters,
          Object.fromEntries(fields.map((field) => [field.id, field])),
          workspace.userId,
          nodes as unknown as Ref<LocalRecordNode>
        ) ?? eq(1, 1);
      return predicate;
    });
    return {
      type: 'record.ranked.ids' as const,
      query: {
        type: 'record.ranked.list' as const,
        userId: workspace.userId,
        databaseId: database.id,
        predicate,
        sorts: view.sorts,
        fields,
        limit: 1,
        ...(view.keyword
          ? {
              keyword: view.keyword,
              manualOrder: view.manualSort ? view.manualRowOrder : undefined,
            }
          : {}),
      },
    };
  }, [enabled, key]);
  const related = getRollupDatabaseIds(
    findRollups(fields, view.filters, view.sorts),
    fields
  );
  const index = useRefreshedQuery(
    input,
    key,
    (event) =>
      'workspace' in event &&
      event.workspace.userId === workspace.userId &&
      (changesDatabaseRows(event, [database.id, ...related]) ||
        event.type === 'document.updated' ||
        event.type === 'document.deleted' ||
        event.type === 'record.activity.updated' ||
        event.type === 'workspace.deleted')
  );
  const slots = useMemo(() => {
    if (!index.data) return;
    const chosen = view.recordIds && new Set(view.recordIds);
    return tableSlots(
      chosen ? index.data.filter((id) => chosen.has(id)) : index.data,
      saved
    );
  }, [index.data, key]);
  const [page, setPage] = useState<Page>();
  const [failed, setFailed] = useState(false);
  const seed = useRef(empty);
  if (!enabled) seed.current = first.data;
  useEffect(() => {
    if (!slots || !enabled) return;
    let stopped = false;
    // A new order invalidates the cursor. Reuse current collection values
    // by ID, including optimistic edits, never positions in the old order.
    const previous =
      page?.slots === slots && page.end <= shown ? page : undefined;
    const ids = pageDelta(slots, previous?.end ?? 0, shown);
    const missing = ids.filter((id) => !nodes.get(id));
    async function read() {
      for (let i = 0; i < missing.length; i += 250) {
        const rows = await window.colanode.executeQuery({
          type: 'node.list',
          userId: workspace.userId,
          filters: [
            { field: ['id'], operator: 'in', value: missing.slice(i, i + 250) },
          ],
          sorts: [],
        });
        if (stopped) return;
        nodes.utils.hold?.(rows);
      }
      const added = ids
        .map((id) => nodes.get(id))
        .filter(
          (row): row is Extract<typeof row, { type: 'record' }> =>
            row?.type === 'record' && row.databaseId === database.id
        );
      if (!stopped && slots) {
        setFailed(false);
        setPage({
          slots,
          end: shown,
          rows: (previous?.rows ?? empty).concat(added),
        });
      }
    }
    void read().catch(() => {
      if (!stopped) setFailed(true);
    });
    return () => {
      stopped = true;
    };
  }, [enabled, slots, shown, nodes, workspace.userId, database.id]);
  const rows = useCurrentRows(
    nodes,
    enabled ? (page?.rows ?? seed.current) : empty
  );
  if (!enabled) return first;
  const ready = !!slots && page?.slots === slots && page.end === shown;
  return {
    ...first,
    data: rows,
    isReady: ready,
    isError: index.isError || failed,
    isFetchingNextPage: !ready,
    hasNextPage: !slots || slots.length > shown,
    fetchNextPage: expand,
  };
}
