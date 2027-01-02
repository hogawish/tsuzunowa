// Modified: explicit bulk edit/delete for the rows selected in the current table.
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import type { RecordFieldsChange } from '@colanode/client/mutations';
import type { MatchingRecord } from '@colanode/client/queries';
import type { LocalRecordNode } from '@colanode/client/types';
import { extractNodeRole, hasNodeRole } from '@colanode/core';
import { TableChosenRowsAction } from '@colanode/ui/components/databases/tables/table-chosen-rows-action';
import { TsuzunowaExport } from '@colanode/ui/components/pages/tsuzunowa-export';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';
import { useApp } from '@colanode/ui/contexts/app';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  bulkEditableField,
  bulkFieldChange,
  deleteRecords,
  type RowResult,
  setRecordFields,
} from '@colanode/ui/lib/record-bulk';
import {
  countRows,
  readReason,
  reportRowWork,
  type RowWork,
  startRowWork,
} from '@colanode/ui/lib/row-work';
import { offerUndo } from '@colanode/ui/lib/trash';

/** A row that was selected without being read has no values here. */
export type SelectedRow = LocalRecordNode | MatchingRecord;

const NAMES_SHOWN = 100;

export const TableBulkActions = ({
  records,
  refresh,
  selectAll,
  clearSelection,
  request,
}: {
  records: SelectedRow[];
  /** Leaves out the rows that no longer match, and returns the others. */
  refresh?: () => Promise<SelectedRow[]>;
  /** Set while the view matches more rows than are selected. */
  selectAll?: {
    count: number;
    /** Whether a filter or the search leaves some rows out. */
    isNarrowed: boolean;
    /** Whether rows are still arriving on this device. */
    isPartial: boolean;
    onSelect: () => void;
  };
  clearSelection: (completed?: Set<string>) => void;
  request?: { action: 'edit' | 'delete'; serial: number } | null;
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const isWeb = useApp().type === 'web';
  const isKept = !!useServer().attributes?.trashDays;
  const [dialog, setDialog] = useState<'edit' | 'delete' | null>(null);
  const [fieldId, setFieldId] = useState('');
  const [value, setValue] = useState('');
  const [clear, setClear] = useState(false);
  const [how, setHow] = useState<'set' | 'add' | 'remove'>('set');
  const [busy, setBusy] = useState<false | 'edit' | 'delete' | 'export'>(false);
  const [error, setError] = useState('');
  const [showExport, setShowExport] = useState(false);
  const fields = database.fields.filter(bulkEditableField);
  const field = fields.find((field) => field.id === fieldId);
  const readRole = (record: SelectedRow) =>
    ('fields' in record
      ? extractNodeRole(record, workspace.userId, workspace.groupRoles)
      : null) ?? database.role;
  const writable = records.filter((record) => !record.locked);
  const canEdit = writable.every(
    (record) =>
      record.createdBy === workspace.userId ||
      hasNodeRole(readRole(record), 'editor')
  );
  const canDelete = writable.every(
    (record) =>
      record.createdBy === workspace.userId ||
      hasNodeRole(readRole(record), 'admin')
  );

  const apply = () => {
    if (busy || !field || !canEdit) return;
    let change: RecordFieldsChange;
    try {
      change = bulkFieldChange(field, value, clear ? 'clear' : how);
    } catch (error) {
      setError(readReason(error, 'Invalid value.'));
      return;
    }
    void run('edit', (records, work) =>
      setRecordFields(
        {
          userId: workspace.userId,
          databaseId: database.id,
          fieldId: field.id,
          change,
        },
        records,
        work
      )
    );
  };

  const remove = () => {
    if (busy || !canDelete) return;
    void run('delete', (records, work) =>
      deleteRecords(workspace.userId, records, work)
    );
  };

  /** Goes on after the dialog is closed, and when this is not shown any more. */
  const run = async (
    action: 'edit' | 'delete',
    change: (records: SelectedRow[], work: RowWork) => Promise<RowResult>
  ) => {
    if (records.length === 0) return;
    const isUndoable = action === 'delete' && isKept;
    const verb = action === 'delete' ? 'Deleted' : 'Updated';
    setBusy(action);
    setDialog(null);
    const work = startRowWork(
      action === 'delete' ? 'Deleting' : 'Updating',
      records.length,
      isWeb
    );
    try {
      const targets = refresh ? await refresh() : records;
      const unlocked = targets.filter((row) => !row.locked);
      const skipped = targets.length - unlocked.length;
      const { completed, failures } = await change(unlocked, work);
      const id = work.end();
      clearSelection(completed);
      const result = {
        verb,
        done: completed.size,
        total: unlocked.length,
        failures,
        isStopped: work.isStopped,
        notes:
          targets.length < records.length
            ? [
                `${countRows(records.length - targets.length)} no longer matched.`,
              ]
            : [],
      };
      if (skipped) result.notes.push(`Skipped ${countRows(skipped)} (locked).`);
      if (!isUndoable || completed.size === 0) {
        reportRowWork({ id, ...result });
        return;
      }
      toast.dismiss(id);
      if (failures.length > 0 || skipped > 0)
        reportRowWork({ id: undefined, ...result });
      offerUndo(`Deleted ${countRows(completed.size)}`, workspace.userId, [
        ...completed,
      ]);
    } catch (error) {
      toast.error('Could not read the selected rows. Nothing was changed.', {
        id: work.end(),
        action: undefined,
        duration: 15_000,
        description: readReason(error, ''),
      });
    } finally {
      setBusy(false);
    }
  };

  const start = (action: 'edit' | 'delete') => {
    setError('');
    // What can be taken back needs no question first.
    if (action === 'delete' && isKept && canDelete) remove();
    else setDialog(action);
  };
  const startRef = useRef(start);
  useEffect(() => {
    startRef.current = start;
  });
  // One from before this was shown is over.
  const handled = useRef(request);
  useEffect(() => {
    if (!request || request === handled.current) return;
    handled.current = request;
    startRef.current(request.action);
  }, [request]);

  if (database.shared || (records.length === 0 && !dialog)) return null;
  return (
    <>
      <div
        className="flex flex-wrap items-center gap-2 border-b bg-accent/40 px-2 py-2"
        role="toolbar"
        aria-label="Selected rows"
      >
        <span className="text-sm">
          {busy === 'edit'
            ? 'Updating…'
            : busy === 'delete'
              ? 'Deleting…'
              : `${records.length.toLocaleString('en')} selected`}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={!!busy || !canEdit || fields.length === 0}
          onClick={() => start('edit')}
        >
          Edit selected
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!!busy || !canDelete}
          onClick={() => start('delete')}
        >
          Delete selected
        </Button>
        <TableChosenRowsAction
          ids={records.map((record) => record.id)}
          disabled={!!busy}
          onDone={() => clearSelection()}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={!!busy}
          onClick={() => setShowExport(true)}
        >
          Export selected
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!!busy}
          onClick={() => clearSelection()}
        >
          Clear selection
        </Button>
        {/* Last, because it arrives a moment later than the buttons before it,
            and must not push them away from under a click. */}
        {selectAll && (
          <Button
            size="sm"
            variant="link"
            disabled={!!busy}
            onClick={selectAll.onSelect}
          >
            {`Select all ${selectAll.count.toLocaleString('en')} ${selectAll.isNarrowed ? 'matching rows' : 'rows'}${selectAll.isPartial ? ' so far' : ''}`}
          </Button>
        )}
      </div>
      <Dialog
        open={showExport}
        onOpenChange={(open) => {
          if (!busy) setShowExport(open);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Export selected rows</DialogTitle>
            <DialogDescription>
              {records.length} selected in {database.name || 'Untitled'}
            </DialogDescription>
          </DialogHeader>
          <TsuzunowaExport
            nodeId={database.id}
            rows={records.map((record) => record.id)}
            title={`${database.name || 'Untitled'} (${records.length} rows)`}
            disabled={!!busy}
            onBusy={(busy) => setBusy(busy && 'export')}
          />
        </DialogContent>
      </Dialog>
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDialog(null);
            setError('');
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {dialog === 'delete'
                ? 'Delete selected rows'
                : 'Edit selected rows'}
            </DialogTitle>
            <DialogDescription>
              {dialog === 'delete'
                ? 'These records and their contents will be deleted. This cannot be undone from this table.'
                : 'Change one field of every selected row. Other fields and page contents stay as they are.'}
            </DialogDescription>
          </DialogHeader>
          <div
            className="max-h-28 overflow-auto rounded border p-2 text-sm"
            aria-label="Rows to change"
          >
            {records.slice(0, NAMES_SHOWN).map((record) => (
              <div key={record.id}>{record.name || 'Untitled'}</div>
            ))}
            {records.length > NAMES_SHOWN && (
              <div className="text-muted-foreground">
                {`and ${(records.length - NAMES_SHOWN).toLocaleString('en')} more`}
              </div>
            )}
          </div>
          {dialog === 'edit' && (
            <div className="flex flex-col gap-3">
              <label className="text-sm">
                Field
                <select
                  className="mt-1 h-9 w-full rounded border bg-background px-2"
                  aria-label="Field to edit"
                  value={fieldId}
                  disabled={!!busy}
                  onChange={(event) => {
                    setFieldId(event.target.value);
                    setValue('');
                    setClear(false);
                    setHow('set');
                  }}
                >
                  <option value="">Choose a field</option>
                  {fields.map((field) => (
                    <option key={field.id} value={field.id}>
                      {field.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={clear}
                  disabled={!!busy}
                  onChange={(event) => setClear(event.target.checked)}
                />
                Clear this field
              </label>
              {field?.type === 'multi_select' && !clear && (
                <fieldset className="flex gap-4 text-sm">
                  <legend className="sr-only">
                    What to do with the values
                  </legend>
                  {(
                    [
                      ['set', 'Replace'],
                      ['add', 'Add'],
                      ['remove', 'Remove'],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="how"
                        checked={how === key}
                        onChange={() => setHow(key)}
                      />
                      {label}
                    </label>
                  ))}
                </fieldset>
              )}
              {field &&
                !clear &&
                (field.type === 'select' || field.type === 'multi_select' ? (
                  <label className="text-sm">
                    {field.type === 'multi_select' ? 'Values' : 'Value'}
                    <select
                      className="mt-1 w-full rounded border bg-background p-2"
                      aria-label="New value"
                      multiple={field.type === 'multi_select'}
                      disabled={!!busy}
                      value={
                        field.type === 'multi_select'
                          ? value
                            ? value.split(',')
                            : []
                          : value
                      }
                      onChange={(event) =>
                        setValue(
                          field.type === 'multi_select'
                            ? Array.from(
                                event.target.selectedOptions,
                                (option) => option.value
                              ).join(',')
                            : event.target.value
                        )
                      }
                    >
                      {field.type === 'select' && (
                        <option value="">Choose an option</option>
                      )}
                      {Object.values(field.options ?? {})
                        .sort((a, b) => a.index.localeCompare(b.index))
                        .map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.name}
                          </option>
                        ))}
                    </select>
                  </label>
                ) : field.type === 'boolean' ? (
                  <select
                    className="h-9 rounded border bg-background px-2"
                    aria-label="New value"
                    value={value || 'false'}
                    disabled={!!busy}
                    onChange={(event) => setValue(event.target.value)}
                  >
                    <option value="false">Unchecked</option>
                    <option value="true">Checked</option>
                  </select>
                ) : (
                  <Input
                    aria-label="New value"
                    disabled={!!busy}
                    value={value}
                    type={
                      field.type === 'number'
                        ? 'number'
                        : field.type === 'date'
                          ? 'date'
                          : 'text'
                    }
                    onChange={(event) => setValue(event.target.value)}
                  />
                ))}
            </div>
          )}
          {error && (
            <p
              role="alert"
              className="max-h-32 overflow-auto whitespace-pre-wrap text-sm text-destructive"
            >
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={!!busy}
              onClick={() => setDialog(null)}
            >
              Cancel
            </Button>
            <Button
              variant={dialog === 'delete' ? 'destructive' : 'default'}
              disabled={
                !!busy ||
                records.length === 0 ||
                (dialog === 'edit' ? !field || !canEdit : !canDelete)
              }
              onClick={dialog === 'delete' ? remove : apply}
            >
              {dialog === 'delete'
                ? `Delete ${records.length} rows`
                : `Apply to ${records.length} rows`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
};
