import { isDeepStrictEqual } from 'node:util';

import {
  generateFractionalIndex,
  getNodeModel,
  IdType,
  type FieldAttributes,
  type FieldValue,
  type NotionRepairFollowupInput,
  type RecordAttributes,
  type SelectOptionAttributes,
} from '@colanode/core';
import type { SelectNode } from '@colanode/server/data/schema';

import {
  persistRepairAttributes,
  readRepairNode,
  repairConflict,
  repairHash,
  repairUnavailable,
  type RepairContext,
  type RepairPreview,
} from './notion-repair-context';

type Candidate = Extract<NotionRepairFollowupInput, { kind: 'column' }>;
type RowResult = {
  recordId: string;
  raw?: string;
  status: 'convert' | 'already-set' | 'skipped';
  reason?: string;
  value?: FieldValue;
};

export async function previewColumnRepair(
  ctx: RepairContext,
  candidate: Candidate
): Promise<RepairPreview> {
  const database = await readRepairNode(ctx, candidate.databaseId);
  const { node, row, nodes } = database;
  if (
    node.type !== 'database' ||
    node.locked ||
    !getNodeModel('database').canUpdateAttributes({
      user: ctx.user,
      tree: nodes,
      node,
      attributes: node,
    })
  )
    throw repairUnavailable();

  const source = node.fields[candidate.sourceFieldId];
  if (source?.type !== 'text')
    throw repairConflict('Select a text column from the original import.');
  const id =
    repairHash([
      'notion-typed-column-v1',
      node.id,
      source.id,
      candidate.fieldType,
    ]).slice(0, 26) + IdType.Field;
  const name = source.name + ' (' + candidate.fieldType + ')';
  const existing = node.fields[id];
  if (
    existing &&
    (existing.type !== candidate.fieldType || existing.name !== name)
  )
    throw repairConflict(
      'The repair column already exists with a different name or type.'
    );
  if (
    Object.values(node.fields).some(
      (field) => field.id !== id && field.name === name
    )
  )
    throw repairConflict('A different column already uses the proposed name.');

  const common = {
    id,
    name,
    index: existing?.index ?? nextIndex(Object.values(node.fields)),
  };
  const options = {
    ...(existing && 'options' in existing ? existing.options : undefined),
  };
  const rowResults: RowResult[] = [];
  const changes: { row: SelectNode; attributes: RecordAttributes }[] = [];
  const versions: (string | null)[] = [];
  for (const recordId of candidate.recordIds) {
    const record = await readRepairNode(ctx, recordId);
    const { node: recordNode } = record;
    if (
      recordNode.type !== 'record' ||
      recordNode.parentId !== node.id ||
      recordNode.databaseId !== node.id ||
      !getNodeModel('record').canUpdateAttributes({
        user: ctx.user,
        tree: record.nodes,
        node: recordNode,
        attributes: recordNode,
      })
    )
      throw repairUnavailable();
    versions.push(record.row.revision);
    const raw = recordNode.fields[source.id];
    const current = recordNode.fields[id];
    const text =
      raw?.type === 'text' || raw?.type === 'string' ? raw.value : undefined;
    const parsed = parseValue(text, candidate);
    if (!parsed) {
      rowResults.push({
        recordId,
        raw: text,
        status: 'skipped',
        reason: !raw || text?.trim() === '' ? 'empty' : 'unrecognized-value',
      });
      continue;
    }

    const choiceIds =
      typeof parsed === 'string'
        ? []
        : parsed.map((label) => optionId(options, id, label));
    if (choiceIds.some((option) => option === null)) {
      rowResults.push({
        recordId,
        raw: text,
        status: 'skipped',
        reason: 'ambiguous-option',
      });
      continue;
    }
    const value: FieldValue =
      typeof parsed === 'string'
        ? { type: 'string', value: parsed }
        : candidate.fieldType === 'select'
          ? { type: 'string', value: choiceIds[0]! }
          : { type: 'string_array', value: choiceIds as string[] };
    if (current !== undefined) {
      rowResults.push(
        isDeepStrictEqual(current, value) &&
          choiceIds.every((option) => !!options[option!])
          ? { recordId, raw: text, status: 'already-set', value }
          : {
              recordId,
              raw: text,
              status: 'skipped',
              reason: 'destination-conflict',
            }
      );
      continue;
    }
    if (Array.isArray(parsed)) {
      for (const [index, label] of parsed.entries()) {
        const option = choiceIds[index]!;
        options[option] ??= {
          id: option,
          name: label,
          color: 'gray',
          index: nextIndex(Object.values(options)),
        };
      }
    }
    rowResults.push({ recordId, raw: text, status: 'convert', value });
    changes.push({
      row: record.row,
      attributes: {
        ...recordNode,
        fields: { ...recordNode.fields, [id]: value },
      },
    });
  }

  const typedField: FieldAttributes =
    candidate.fieldType === 'date'
      ? { ...common, type: 'date' }
      : { ...common, type: candidate.fieldType, options };
  const details = {
    sourceField: source,
    typedField,
    rows: rowResults,
    originalTextPreserved: true,
  };
  const version = [row.revision, versions];
  if (!changes.length)
    return {
      status: rowResults.some((row) => row.status === 'already-set')
        ? 'already-applied'
        : 'blocked',
      version,
      details,
    };

  return {
    status: 'ready',
    version,
    details,
    apply: async () => {
      const events = [];
      if (!isDeepStrictEqual(existing, typedField)) {
        events.push(
          await persistRepairAttributes(ctx, row, {
            ...node,
            fields: { ...node.fields, [id]: typedField },
          })
        );
      }
      for (const change of changes)
        events.push(
          await persistRepairAttributes(ctx, change.row, change.attributes)
        );
      return events;
    },
  };
}

function parseValue(
  raw: string | undefined,
  candidate: Candidate
): string | string[] | null {
  const text = raw?.trim();
  if (!text) return null;
  if (candidate.fieldType === 'select') return [text];
  if (candidate.fieldType === 'date') return parseDate(text);

  let values: unknown;
  if (candidate.multiSelectFormat === 'json') {
    try {
      values = JSON.parse(text);
    } catch {
      return null;
    }
  } else {
    // Explicit split mode. Leave quoted values for the JSON representation.
    if (text.includes('"')) return null;
    values = text.split(',');
  }
  if (
    !Array.isArray(values) ||
    !values.length ||
    !values.every((value) => typeof value === 'string' && value.trim())
  )
    return null;
  return [...new Set((values as string[]).map((value) => value.trim()))];
}

function parseDate(text: string): string | null {
  const match =
    /^(\d{4}-\d\d-\d\d)(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.exec(
      text
    );
  if (!match) return null;
  const day = new Date(match[1] + 'T00:00:00.000Z');
  const instant = new Date(text);
  if (
    !Number.isFinite(day.valueOf()) ||
    !Number.isFinite(instant.valueOf()) ||
    day.toISOString().slice(0, 10) !== match[1] ||
    text.includes('T24:')
  )
    return null;
  return instant.toISOString();
}

function optionId(
  options: Record<string, SelectOptionAttributes>,
  fieldId: string,
  label: string
) {
  const matching = Object.values(options).filter(
    (option) => option.name === label
  );
  if (matching.length) return matching.length === 1 ? matching[0]!.id : null;
  const id =
    repairHash(['notion-typed-column-option-v1', fieldId, label]).slice(0, 26) +
    IdType.SelectOption;
  return options[id] ? null : id;
}

function nextIndex(items: { index: string }[]) {
  return generateFractionalIndex(
    items
      .map((item) => item.index)
      .sort()
      .at(-1) ?? null,
    null
  );
}
