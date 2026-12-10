import { useState, type ReactNode } from 'react';

import type { FieldAttributes, FieldValue } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Link } from '@colanode/ui/components/ui/link';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@colanode/ui/components/ui/table';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  useBrowseRead,
  useOnline,
} from '@colanode/ui/hooks/use-workspace-browse-read';

type PageCursor = string | undefined;

const ViewPager = ({
  previous,
  next,
}: {
  previous?: () => void;
  next?: () => void;
}) =>
  previous || next ? (
    <div className="mt-3 flex gap-2">
      <Button
        variant="outline"
        size="sm"
        onClick={previous}
        disabled={!previous}
      >
        Previous
      </Button>
      <Button variant="outline" size="sm" onClick={next} disabled={!next}>
        Next
      </Button>
    </div>
  ) : null;

const RetryViews = ({ retry }: { retry: () => unknown }) => (
  <div className="flex items-center gap-2">
    <p role="status">Could not read from the server.</p>
    <Button variant="outline" size="sm" onClick={() => void retry()}>
      Try again
    </Button>
  </div>
);

export const WorkspaceBrowseDatabase = ({
  databaseId,
  records,
}: {
  databaseId: string;
  records: ReactNode;
}) => {
  const { userId } = useWorkspace();
  const online = useOnline();
  const [selected, setSelected] = useState<{ id: string; name: string }>();
  const [showRecords, setShowRecords] = useState(false);
  const [cursors, setCursors] = useState<PageCursor[]>([undefined]);
  const openViews = () => {
    setSelected(undefined);
    setShowRecords(false);
  };
  if (showRecords)
    return (
      <section>
        <Button variant="outline" size="sm" onClick={openViews}>
          Database views
        </Button>
        {records}
      </section>
    );
  if (selected)
    return (
      <section className="space-y-3">
        <Button variant="outline" size="sm" onClick={openViews}>
          Database views
        </Button>
        <h2 className="text-lg font-medium">{selected.name}</h2>
        <BrowseTable
          key={selected.id}
          databaseId={databaseId}
          viewId={selected.id}
          name={selected.name}
        />
      </section>
    );
  return (
    <section className="space-y-3" aria-label="Database views">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-medium">Database views</h2>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setShowRecords(true)}
          disabled={!online}
        >
          All records
        </Button>
      </div>
      {!online ? (
        <p role="status">Database views are available online.</p>
      ) : (
        <ViewList
          databaseId={databaseId}
          userId={userId}
          cursor={cursors.at(-1)}
          previous={
            cursors.length > 1
              ? () => setCursors(cursors.slice(0, -1))
              : undefined
          }
          next={(cursor) => setCursors([...cursors, cursor])}
          select={setSelected}
        />
      )}
    </section>
  );
};

const ViewList = ({
  databaseId,
  userId,
  cursor,
  previous,
  next,
  select,
}: {
  databaseId: string;
  userId: string;
  cursor: PageCursor;
  previous?: () => void;
  next: (cursor: string) => void;
  select: (view: { id: string; name: string }) => void;
}) => {
  const query = useBrowseRead({
    type: 'workspace.browse',
    operation: 'views',
    userId,
    databaseId,
    cursor,
  });
  if (query.isFetching) return <p role="status">Loading views…</p>;
  if (query.data?.kind === 'denied')
    return <p role="status">This database is unavailable.</p>;
  if (query.data?.kind !== 'views') return <RetryViews retry={query.refetch} />;
  const { items, nextCursor } = query.data.views;
  return (
    <>
      {items.length === 0 && <p>No saved views.</p>}
      <ul className="divide-y">
        {items.map((view) => (
          <li
            key={view.id}
            className="flex items-center justify-between gap-3 py-1"
          >
            {view.layout === 'table' ? (
              <Button variant="ghost" size="sm" onClick={() => select(view)}>
                {view.name}
              </Button>
            ) : (
              <span className="px-3 text-sm">{view.name}</span>
            )}
            <span className="text-xs text-muted-foreground">
              {view.layout === 'table'
                ? 'Table'
                : `${view.layout} · Open in the standard app`}
            </span>
          </li>
        ))}
      </ul>
      <ViewPager
        previous={previous}
        next={nextCursor ? () => next(nextCursor) : undefined}
      />
    </>
  );
};

const formatCell = (field: FieldAttributes, value?: FieldValue): string => {
  if (!value) return '—';
  if (field.type === 'select' && typeof value.value === 'string')
    return field.options?.[value.value]?.name ?? value.value;
  if (field.type === 'multi_select' && Array.isArray(value.value))
    return value.value.map((id) => field.options?.[id]?.name ?? id).join(', ');
  if (typeof value.value === 'boolean') return value.value ? 'Yes' : 'No';
  return String(value.value);
};

const BrowseTable = ({
  databaseId,
  viewId,
  name,
}: {
  databaseId: string;
  viewId: string;
  name: string;
}) => {
  const { userId } = useWorkspace();
  const online = useOnline();
  const [cursors, setCursors] = useState<PageCursor[]>([undefined]);
  const query = useBrowseRead({
    type: 'workspace.browse',
    operation: 'table',
    userId,
    databaseId,
    viewId,
    cursor: cursors.at(-1),
  });
  if (!online) return <p role="status">Database views are available online.</p>;
  if (query.isFetching) return <p role="status">Loading records…</p>;
  if (query.data?.kind === 'denied')
    return <p role="status">This view is unavailable.</p>;
  if (query.data?.kind === 'unsupported-view')
    return (
      <p role="status">
        This view uses settings available in the standard app.
      </p>
    );
  if (query.data?.kind === 'table-too-large')
    return (
      <p role="status">
        These records exceed the preview size limit. Open the view in the
        standard app.
      </p>
    );
  if (query.data?.kind === 'view-changed')
    return (
      <div className="flex items-center gap-2">
        <p role="status">The view or a previous record changed.</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setCursors([undefined])}
        >
          Open first page
        </Button>
      </div>
    );
  if (query.data?.kind !== 'table') return <RetryViews retry={query.refetch} />;
  const { rows, columns, nameField, nameWidth, nextCursor } = query.data.table;
  return (
    <>
      <Table aria-label={name}>
        <TableHeader>
          <TableRow>
            <TableHead style={{ minWidth: nameWidth ?? undefined }}>
              {nameField}
            </TableHead>
            {columns.map(({ field, width }) => (
              <TableHead
                key={field.id}
                style={{ minWidth: width ?? undefined }}
              >
                {field.name}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell>
                <Link
                  to="/workspace/$userId/$nodeId"
                  params={{ userId, nodeId: row.id }}
                  className="underline"
                >
                  {row.name}
                </Link>
              </TableCell>
              {columns.map(({ field }) => (
                <TableCell key={field.id}>
                  {formatCell(field, row.fields[field.id])}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {rows.length === 0 && <p>No matching records.</p>}
      <ViewPager
        previous={
          cursors.length > 1
            ? () => setCursors(cursors.slice(0, -1))
            : undefined
        }
        next={
          nextCursor ? () => setCursors([...cursors, nextCursor]) : undefined
        }
      />
    </>
  );
};
