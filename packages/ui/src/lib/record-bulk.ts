// Modified: typed values for the table's explicit single-field bulk edit.
import {
  RECORDS_PER_CHANGE,
  type RecordFieldsChange,
  type RecordFieldsSetMutationInput,
} from '@colanode/client/mutations';
import type { FieldAttributes, FieldValue } from '@colanode/core';
import {
  readReason,
  type RowFailure,
  type RowWork,
} from '@colanode/ui/lib/row-work';
import { wait } from '@colanode/ui/lib/wait';

export const bulkEditableField = (field: FieldAttributes) =>
  [
    'text',
    'url',
    'email',
    'phone',
    'number',
    'date',
    'boolean',
    'select',
    'multi_select',
  ].includes(field.type);

export const bulkFieldValue = (
  field: FieldAttributes,
  value: string,
  clear = false
): FieldValue | null => {
  if (!bulkEditableField(field))
    throw new Error('This field cannot be edited in bulk.');
  if (clear) return null;
  switch (field.type) {
    case 'boolean':
      return { type: 'boolean', value: value === 'true' };
    case 'number': {
      const number = Number(value);
      if (value.trim() === '' || !Number.isFinite(number))
        throw new Error('Enter a valid number.');
      return { type: 'number', value: number };
    }
    case 'select':
      if (!field.options?.[value]) throw new Error('Choose an option.');
      return { type: 'string', value };
    case 'multi_select': {
      const values = value ? value.split(',') : [];
      if (values.some((id) => !field.options?.[id]))
        throw new Error('Choose existing options.');
      return { type: 'string_array', value: values };
    }
    case 'date': {
      const date = new Date(value);
      if (!value || !Number.isFinite(date.getTime()))
        throw new Error('Enter a valid date.');
      return { type: 'string', value: date.toISOString() };
    }
    case 'text':
      return value === '' ? null : { type: 'text', value };
    default:
      return value === '' ? null : { type: 'string', value };
  }
};

/** What the dialog asks for, checked against the column. */
export const bulkFieldChange = (
  field: FieldAttributes,
  value: string,
  how: 'clear' | 'set' | 'add' | 'remove'
): RecordFieldsChange => {
  if (how === 'clear' || how === 'set')
    return {
      action: 'set',
      value: bulkFieldValue(field, value, how === 'clear'),
    };
  const chosen = bulkFieldValue(field, value);
  if (chosen?.type !== 'string_array' || chosen.value.length === 0)
    throw new Error('Choose at least one option.');
  return { action: how, optionIds: chosen.value };
};

type Row = { id: string; name: string };

export type RowResult = { completed: Set<string>; failures: RowFailure[] };

/** Asks for a hundred rows at a time, so that other work gets its turn. */
export const setRecordFields = async (
  input: Omit<RecordFieldsSetMutationInput, 'type' | 'recordIds'>,
  rows: Row[],
  work: RowWork
): Promise<RowResult> => {
  const completed = new Set<string>();
  const failures: RowFailure[] = [];
  for (let at = 0; at < rows.length && !work.isStopped; ) {
    const batch = rows.slice(at, at + RECORDS_PER_CHANGE);
    const reasons = new Map<string, string>();
    try {
      const result = await window.colanode.executeMutation({
        type: 'record.fields.set',
        ...input,
        recordIds: batch.map(({ id }) => id),
      });
      if (!result.success) throw new Error(result.error.message);
      const { waitFor } = result.output;
      if (waitFor > 0) {
        const until = Date.now() + waitFor;
        while (Date.now() < until && !work.isStopped) await wait(250);
        continue;
      }
      for (const { id, reason } of result.output.failures)
        reasons.set(id, reason);
    } catch (error) {
      const reason = readReason(error, 'Could not update.');
      for (const { id } of batch) reasons.set(id, reason);
    }
    for (const { id, name } of batch) {
      const reason = reasons.get(id);
      if (reason === undefined) completed.add(id);
      else failures.push({ id, name, reason });
    }
    at += batch.length;
    work.report(at);
  }
  return { completed, failures };
};

export const deleteRecords = async (
  userId: string,
  rows: Row[],
  work: RowWork
): Promise<RowResult> => {
  const completed = new Set<string>();
  const failures: RowFailure[] = [];
  for (const { id, name } of rows) {
    if (work.isStopped) break;
    try {
      const result = await window.colanode.executeMutation({
        type: 'node.delete',
        userId,
        nodeId: id,
      });
      if (!result.success) throw new Error(result.error.message);
      completed.add(id);
    } catch (error) {
      failures.push({
        id,
        name,
        reason: readReason(error, 'Could not delete.'),
      });
    }
    work.report(completed.size + failures.length);
  }
  return { completed, failures };
};
