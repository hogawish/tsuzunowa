import { useEffect, useRef, useState, type ReactNode } from 'react';

import type {
  BrowseBoardColumns,
  FieldAttributes,
  FieldValue,
} from '@colanode/core';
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
type SupportedView = { id: string; name: string; layout: 'table' | 'board' };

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
  const [selected, setSelected] = useState<SupportedView>();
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
        {selected.layout === 'board' ? (
          <BrowseBoard
            key={selected.id}
            databaseId={databaseId}
            viewId={selected.id}
          />
        ) : (
          <BrowseTable
            key={selected.id}
            databaseId={databaseId}
            viewId={selected.id}
            name={selected.name}
          />
        )}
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
  select: (view: SupportedView) => void;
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
        {items.map(({ id, name, layout }) => (
          <li key={id} className="flex items-center justify-between gap-3 py-1">
            {layout === 'table' || layout === 'board' ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => select({ id, name, layout })}
              >
                {name}
              </Button>
            ) : (
              <span className="px-3 text-sm">{name}</span>
            )}
            <span className="text-xs text-muted-foreground">
              {layout === 'table'
                ? 'Table'
                : layout === 'board'
                  ? 'Board'
                  : `${layout} · Open in the standard app`}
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

const BrowseBoard = ({
  databaseId,
  viewId,
}: {
  databaseId: string;
  viewId: string;
}) => {
  const { userId } = useWorkspace();
  const online = useOnline();
  const [cursors, setCursors] = useState<PageCursor[]>([undefined]);
  const cursor = cursors.at(-1);
  const query = useBrowseRead({
    type: 'workspace.browse',
    operation: 'board',
    userId,
    databaseId,
    viewId,
    cursor,
  });
  const reload = () =>
    cursor ? setCursors([undefined]) : void query.refetch();

  if (!online) return <p role="status">Database views are available online.</p>;
  if (query.isFetching) return <p role="status">Loading columns…</p>;
  if (query.data?.kind === 'denied')
    return <p role="status">This view is unavailable.</p>;
  if (
    query.data?.kind === 'unsupported-view' ||
    query.data?.kind === 'table-too-large'
  )
    return (
      <p role="status">
        Open this board in the standard app to use its saved settings.
      </p>
    );
  if (query.data?.kind === 'view-changed')
    return (
      <div className="flex items-center gap-2">
        <p role="status">The board changed.</p>
        <Button variant="outline" size="sm" onClick={reload}>
          Reload board
        </Button>
      </div>
    );
  if (query.data?.kind !== 'board') return <RetryViews retry={query.refetch} />;

  const { columns, version, nextCursor } = query.data.board;
  return (
    <>
      <div
        className="flex items-start gap-3 overflow-x-auto pb-3"
        aria-label="Board columns"
        tabIndex={0}
      >
        {columns.map((column) => (
          <BrowseBoardColumn
            key={JSON.stringify([version, column.id])}
            databaseId={databaseId}
            viewId={viewId}
            version={version}
            column={column}
            reload={reload}
          />
        ))}
      </div>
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

type BoardColumnProps = {
  databaseId: string;
  viewId: string;
  version: string;
  column: BrowseBoardColumns['columns'][number];
  reload: () => void;
};

const BrowseBoardColumn = (props: BoardColumnProps) => {
  const ref = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  const [cursors, setCursors] = useState<PageCursor[]>([undefined]);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry)
        setVisible(entry.isIntersecting && entry.intersectionRatio > 0);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);

  return (
    <section
      ref={ref}
      className="w-64 shrink-0 space-y-2 rounded-md bg-muted/40 p-3"
      aria-label={props.column.name}
    >
      <h3 className="break-words text-sm font-medium">{props.column.name}</h3>
      {visible ? (
        <BrowseBoardCards
          {...props}
          cursors={cursors}
          setCursors={setCursors}
        />
      ) : (
        <Button variant="ghost" size="sm" onClick={() => setVisible(true)}>
          Load cards
        </Button>
      )}
    </section>
  );
};

const BrowseBoardCards = ({
  databaseId,
  viewId,
  version,
  column,
  reload,
  cursors,
  setCursors,
}: BoardColumnProps & {
  cursors: PageCursor[];
  setCursors: (cursors: PageCursor[]) => void;
}) => {
  const { userId } = useWorkspace();
  const query = useBrowseRead({
    type: 'workspace.browse',
    operation: 'board-column',
    userId,
    databaseId,
    viewId,
    version,
    column: column.id,
    cursor: cursors.at(-1),
  });
  if (query.isFetching) return <p role="status">Loading cards…</p>;
  if (query.data?.kind === 'denied')
    return <p role="status">This view is unavailable.</p>;
  if (
    query.data?.kind === 'unsupported-view' ||
    query.data?.kind === 'table-too-large'
  )
    return (
      <p role="status">
        Open this column in the standard app to use its saved settings.
      </p>
    );
  if (query.data?.kind === 'view-changed')
    return (
      <Button variant="outline" size="sm" onClick={reload}>
        Reload changed board
      </Button>
    );
  if (query.data?.kind !== 'board-column')
    return <RetryViews retry={query.refetch} />;
  const { rows, columns, nextCursor } = query.data.page;

  return (
    <>
      <ul className="space-y-2">
        {rows.map((row) => (
          <li
            key={row.id}
            className="space-y-1 rounded-md border bg-background p-3"
          >
            <Link
              to="/workspace/$userId/$nodeId"
              params={{ userId, nodeId: row.id }}
              className="block break-words text-sm font-medium underline-offset-2 hover:underline"
            >
              {row.name}
            </Link>
            <dl className="space-y-1 text-xs text-muted-foreground">
              {columns.map(({ field }) =>
                row.fields[field.id] ? (
                  <div
                    key={field.id}
                    className="flex flex-wrap gap-x-2 break-all"
                  >
                    <dt>{field.name}</dt>
                    <dd className="text-foreground">
                      {formatCell(field, row.fields[field.id])}
                    </dd>
                  </div>
                ) : null
              )}
            </dl>
          </li>
        ))}
      </ul>
      {rows.length === 0 && (
        <p className="text-sm text-muted-foreground">No matching cards.</p>
      )}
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
