import { eq, inArray, useLiveQuery } from '@tanstack/react-db';
import { isEqual } from 'lodash-es';
import { ArrowRight } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { toast } from 'sonner';

import type { LocalPageNode, LocalRecordNode } from '@colanode/client/types';
import {
  readCellAsNow,
  writeCell,
  type FieldAttributes,
  type HistoryBlock,
  type HistoryBodyChange,
  type HistoryCell,
  type HistoryEntry,
  type NodeRole,
} from '@colanode/core';
import { RecordDatabase } from '@colanode/ui/components/records/record-database';
import { RecordFieldValue } from '@colanode/ui/components/records/record-field-value';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useDatabase } from '@colanode/ui/contexts/database';
import { RecordContext } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { isRecordFieldEmpty } from '@colanode/ui/lib/records';

type HistoryNode = LocalPageNode | LocalRecordNode;
type EntryOf<Kind extends HistoryEntry['kind']> = Extract<
  HistoryEntry,
  { kind: Kind }
>;

/** What was changed in a page or row. For whoever can edit it. */
export const HistoryDialog = ({
  node,
  role,
}: {
  node: HistoryNode;
  role: NodeRole;
}) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        History
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>History</DialogTitle>
            <DialogDescription>Changes of the last 30 days</DialogDescription>
          </DialogHeader>
          {open &&
            (node.type === 'record' ? (
              <RecordDatabase id={node.databaseId} role={role}>
                <RecordHistory record={node} />
              </RecordDatabase>
            ) : (
              <HistoryList node={node} nameLabel="Title" fields={[]} />
            ))}
        </DialogContent>
      </Dialog>
    </>
  );
};

const RecordHistory = ({ record }: { record: LocalRecordNode }) => {
  const { fields, nameField } = useDatabase();
  return (
    <HistoryList
      node={record}
      nameLabel={nameField?.name ?? 'Name'}
      fields={fields}
    />
  );
};

const useHistory = (node: HistoryNode) => {
  const { userId } = useWorkspace();
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const latest = useRef(0);

  const load = useCallback(
    async (before?: string) => {
      const request = ++latest.current;
      const data = await window.colanode
        .executeQuery({
          type: 'change.history',
          userId,
          nodeId: node.id,
          before,
        })
        .catch(() => null);
      if (request !== latest.current) return;
      if (!data) {
        // Also when it was shown before: the access may be gone.
        setEntries([]);
        setNextCursor(null);
        setState('failed');
        return;
      }
      setState('ready');
      setEntries((shown) =>
        before ? [...shown, ...data.entries] : data.entries
      );
      setNextCursor(data.nextCursor);
    },
    [userId, node.id]
  );

  // Again when an edit of this row or page has reached the server.
  useEffect(() => {
    void load();
    return () => {
      latest.current += 1;
    };
  }, [load, node.serverRevision]);

  return { entries, nextCursor, state, load };
};

const HistoryList = ({
  node,
  nameLabel,
  fields,
}: {
  node: HistoryNode;
  nameLabel: string;
  fields: FieldAttributes[];
}) => {
  const { entries, nextCursor, state, load } = useHistory(node);
  const { collections, userId } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const locked = !!node.locked;

  const restore = (change: (draft: HistoryNode) => void) => {
    if (!collections.nodes.has(node.id)) return;
    collections.nodes.update(node.id, (draft) => {
      if (draft.type === 'page' || draft.type === 'record') change(draft);
    });
  };

  const restoreBody = async (entry: EntryOf<'body' | 'lost-body'>) => {
    setBusy(true);
    try {
      const result = await window.colanode.executeMutation({
        type: 'document.restore',
        userId,
        nodeId: node.id,
        range: entry.range,
      });
      if (!result.success) toast.error(result.error.message);
      await load();
    } catch {
      toast.error('Could not restore the body.');
    } finally {
      setBusy(false);
    }
  };

  if (state === 'loading')
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (state === 'failed')
    return (
      <p role="alert" className="text-sm">
        History is unavailable. Check your connection or access and try again.
      </p>
    );

  const rows = entries.map((entry) => {
    if (entry.kind === 'body' || entry.kind === 'lost-body')
      return (
        <BodyRow
          key={entry.id}
          nodeId={node.id}
          entry={entry}
          action={
            !locked && (
              <RestoreButton
                disabled={busy}
                onClick={() => void restoreBody(entry)}
              />
            )
          }
        />
      );
    if (entry.kind === 'lost-text')
      return (
        <HistoryRow key={entry.id} entry={entry} label="" action={null}>
          <div className="leading-6 wrap-anywhere">
            {entry.text} <NotKept />
          </div>
        </HistoryRow>
      );
    if (entry.kind === 'name' || entry.kind === 'lost-name') {
      // What was lost comes back, and what was changed goes back.
      const value = entry.kind === 'name' ? entry.before : entry.after;
      return (
        <HistoryRow
          key={entry.id}
          entry={entry}
          label={nameLabel}
          action={
            !locked && (
              <RestoreButton
                disabled={node.name === value}
                onClick={() =>
                  restore((draft) => {
                    draft.name = value;
                  })
                }
              />
            )
          }
        >
          <BeforeAfter
            before={entry.before === null ? null : entry.before || <Empty />}
            after={entry.after || <Empty />}
            isLost={entry.kind === 'lost-name'}
          />
        </HistoryRow>
      );
    }
    const field = fields.find(({ id }) => id === entry.fieldId);
    if (!field || node.type !== 'record') return null;
    const cell = entry.kind === 'field' ? entry.before : entry.after;
    return (
      <HistoryRow
        key={entry.id}
        entry={entry}
        label={field.name}
        action={
          !locked && (
            <RestoreButton
              disabled={isEqual(readCellAsNow(node.fields, field), cell)}
              onClick={() =>
                restore((draft) => {
                  if (draft.type !== 'record') return;
                  const values = { ...draft.fields };
                  writeCell(values, field, cell);
                  draft.fields = values;
                })
              }
            />
          )
        }
      >
        <BeforeAfter
          before={
            entry.before && (
              <Cell record={node} field={field} cell={entry.before} />
            )
          }
          after={<Cell record={node} field={field} cell={entry.after} />}
          isLost={entry.kind === 'lost-field'}
        />
      </HistoryRow>
    );
  });

  return (
    <>
      {entries.length === 0 && !nextCursor ? (
        <p className="text-sm text-muted-foreground">
          Nothing was changed in the last 30 days.
        </p>
      ) : (
        <ul className="divide-y text-sm">{rows}</ul>
      )}
      {nextCursor && (
        <Button
          variant="outline"
          size="sm"
          className="justify-self-start"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void load(nextCursor).finally(() => setBusy(false));
          }}
        >
          Show older changes
        </Button>
      )}
    </>
  );
};

const RestoreButton = (props: { disabled: boolean; onClick: () => void }) => (
  <Button size="sm" variant="ghost" {...props}>
    Restore
  </Button>
);

const HistoryRow = ({
  entry,
  label,
  action,
  children,
  details,
}: {
  entry: HistoryEntry;
  label: string;
  action: ReactNode;
  children: ReactNode;
  details?: ReactNode;
}) => (
  <li className="py-1.5">
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 sm:grid-cols-[9.5rem_7rem_7rem_minmax(0,1fr)_4.5rem]">
      <time
        dateTime={entry.at}
        className="leading-8 whitespace-nowrap text-muted-foreground"
      >
        {new Date(entry.at).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })}
      </time>
      <span className="py-1.5 leading-5 wrap-anywhere max-sm:col-span-2">
        <People ids={entry.userIds} />
      </span>
      <span className="py-1.5 leading-5 wrap-anywhere text-muted-foreground max-sm:col-span-2">
        {label}
      </span>
      <div className="max-h-37 min-w-0 overflow-y-auto py-1 max-sm:col-span-2">
        {children}
      </div>
      <div className="justify-self-end max-sm:col-start-2 max-sm:row-start-1">
        {action}
      </div>
    </div>
    {details}
  </li>
);

const People = ({ ids }: { ids: string[] }) => {
  const { collections, userId } = useWorkspace();
  const key = ids.join();
  const { data } = useLiveQuery(
    (q) =>
      q
        .from({ users: collections.users })
        .where(({ users }) =>
          ids.length === 1 ? eq(users.id, ids[0]) : inArray(users.id, ids)
        )
        .select(({ users }) => ({ id: users.id, name: users.name })),
    [userId, key]
  );
  return ids
    .map((id) => data.find((user) => user.id === id)?.name ?? 'Unknown')
    .join(', ');
};

/** Lost to an edit of somebody who did not know of it. */
const NotKept = () => (
  <span className="whitespace-nowrap text-muted-foreground">not kept</span>
);

const Empty = () => <span className="text-muted-foreground">(empty)</span>;

const BeforeAfter = ({
  before,
  after,
  isLost,
}: {
  /** Null when it is not known any more. */
  before: ReactNode;
  after: ReactNode;
  isLost: boolean;
}) => (
  <div className="flex min-w-0 items-start gap-2 leading-6">
    {before !== null && (
      <>
        <div className="max-w-[48%] shrink-0 wrap-anywhere">{before}</div>
        <ArrowRight
          role="img"
          aria-label="changed to"
          className="mt-1 size-4 shrink-0 text-muted-foreground"
        />
      </>
    )}
    <div className="min-w-0 wrap-anywhere">{after}</div>
    {isLost && <NotKept />}
  </div>
);

/** A value the way the cell of the row shows it, with everything in it. */
const Cell = ({
  record,
  field,
  cell,
}: {
  record: LocalRecordNode;
  field: FieldAttributes;
  cell: HistoryCell;
}) => {
  const shown = { ...record, fields: cell, canEdit: false };
  if (isRecordFieldEmpty(shown, field)) return <Empty />;
  const value = cell[field.id];
  // The cell itself only has room for the first of several rows or people.
  const cells =
    (field.type === 'relation' || field.type === 'collaborator') &&
    value?.type === 'string_array'
      ? value.value.map((id) => ({ [field.id]: { ...value, value: [id] } }))
      : [cell];
  return cells.map((fields, at) => (
    <RecordContext.Provider key={at} value={{ ...shown, fields }}>
      <RecordFieldValue field={field} readOnly wrap />
    </RecordContext.Provider>
  ));
};

const BodyRow = ({
  nodeId,
  entry,
  action,
}: {
  nodeId: string;
  entry: EntryOf<'body' | 'lost-body'>;
  action: ReactNode;
}) => {
  const { userId } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [changes, setChanges] = useState<HistoryBodyChange[] | null>();

  const toggle = async () => {
    setOpen(!open);
    if (open || changes) return;
    setChanges(undefined);
    const data = await window.colanode
      .executeQuery({
        type: 'change.history.body',
        userId,
        nodeId,
        range: entry.range,
      })
      .catch(() => null);
    setChanges(data?.changes ?? null);
  };

  return (
    <HistoryRow
      entry={entry}
      label="Body"
      action={action}
      details={
        open && (
          <div className="mb-2 rounded border p-3">
            {changes === undefined ? (
              <p className="text-muted-foreground">Loading…</p>
            ) : changes === null ? (
              <p role="alert">These changes are unavailable.</p>
            ) : (
              <ul className="space-y-3">
                {changes.map((change) => (
                  <li key={change.id}>
                    <p className="font-medium capitalize">{change.kind}</p>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <BlockText label="Before" block={change.before} />
                      <BlockText label="After" block={change.after} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      }
    >
      <button
        type="button"
        aria-expanded={open}
        className="cursor-pointer leading-6 underline underline-offset-4"
        onClick={() => void toggle()}
      >
        {entry.changes === 1 ? '1 change' : `${entry.changes} changes`}
      </button>
      {entry.kind === 'lost-body' && (
        <>
          {' '}
          <NotKept />
        </>
      )}
    </HistoryRow>
  );
};

const BlockText = ({
  label,
  block,
}: {
  label: string;
  block: HistoryBlock | null;
}) => (
  <div className="min-w-0">
    <p className="text-muted-foreground">{label}</p>
    <p className="break-words whitespace-pre-wrap">
      {block ? block.text || `[${block.type}]` : '—'}
    </p>
  </div>
);
