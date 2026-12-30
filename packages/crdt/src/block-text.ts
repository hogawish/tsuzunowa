/* eslint-disable @typescript-eslint/no-explicit-any */
import { diffChars } from 'diff';
import { isEqual } from 'lodash-es';
import * as Y from 'yjs';

type Mark = { type: string; attrs?: Record<string, any> | null };
export type Leaf = {
  type: string;
  text?: string | null;
  attrs?: Record<string, any> | null;
  marks?: Mark[] | null;
};

type Attributes = Record<string, any>;
/** A run of characters with the same marks, or one thing that is no text. */
type Run = {
  insert: string | Record<string, any>;
  length: number;
  marks: Attributes;
};

// Stands for a mention or a line break while two texts are compared.
const OBJECT = '\uFFFC';
// Two long texts with little in common take seconds to compare. Past this many
// changes the part that differs is replaced as a whole.
const CHANGES_LIMIT = 1000;

const toAttributes = (marks: Mark[] | null | undefined): Attributes =>
  Object.fromEntries(
    (marks ?? []).map(({ type, attrs }) => [type, attrs ?? true])
  );

const toRuns = (leaves: Leaf[]): Run[] => {
  const runs: Run[] = [];
  for (const leaf of leaves) {
    const marks = toAttributes(leaf.marks);
    if (leaf.type !== 'text') {
      runs.push({
        insert: { type: leaf.type, ...(leaf.attrs && { attrs: leaf.attrs }) },
        length: 1,
        marks,
      });
      continue;
    }
    if (!leaf.text) continue;
    const last = runs.at(-1);
    if (last && typeof last.insert === 'string' && isEqual(last.marks, marks)) {
      last.insert += leaf.text;
      last.length += leaf.text.length;
    } else {
      runs.push({ insert: leaf.text, length: leaf.text.length, marks });
    }
  }
  return runs;
};

const readRuns = (text: Y.Text): Run[] => {
  const runs: Run[] = [];
  for (const { insert, attributes } of text.toDelta()) {
    const marks: Attributes = attributes ?? {};
    const last = runs.at(-1);
    // A mark set and taken off again can leave a cut between equal parts.
    if (
      typeof insert === 'string' &&
      typeof last?.insert === 'string' &&
      isEqual(last.marks, marks)
    ) {
      last.insert += insert;
      last.length += insert.length;
    } else {
      runs.push({
        insert,
        length: typeof insert === 'string' ? insert.length : 1,
        marks,
      });
    }
  }
  return runs;
};

const plain = (runs: Run[]) =>
  runs
    .map(({ insert }) => (typeof insert === 'string' ? insert : OBJECT))
    .join('');

const toLeaves = (runs: Run[]): Leaf[] =>
  runs.map(({ insert, marks }) => {
    // The order in which marks were applied can differ between two devices.
    const names = Object.keys(marks).sort();
    return {
      ...(typeof insert === 'string'
        ? { type: 'text', text: insert }
        : (insert as { type: string })),
      ...(names.length > 0 && {
        marks: names.map((type) => ({
          type,
          ...(marks[type] !== true && { attrs: marks[type] }),
        })),
      }),
    };
  });

export const readLeaves = (text: Y.Text): Leaf[] => toLeaves(readRuns(text));

const ordered = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(ordered)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, item]) => [key, ordered(item)])
        )
      : value;

/**
 * The same leaves, in the one form in which they are read back. The order of
 * the keys can differ from device to device, and is made the same too.
 */
export const normalizeLeaves = (leaves: Leaf[]) =>
  ordered(toLeaves(toRuns(leaves))) as Leaf[];

const isLowSurrogate = (text: string, index: number) => {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/** The parts to keep, take out and put in. Only the middle is searched. */
const compare = (before: string, after: string) => {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  if (isLowSurrogate(before, start) || isLowSurrogate(after, start)) start--;
  let end = 0;
  while (
    end < shorter - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  if (end > 0 && isLowSurrogate(before, before.length - end)) end--;
  const from = before.slice(start, before.length - end);
  const to = after.slice(start, after.length - end);
  const parts: { kind: 'keep' | 'delete' | 'insert'; length: number }[] = [];
  if (start) parts.push({ kind: 'keep', length: start });
  if (!from || !to) {
    if (from) parts.push({ kind: 'delete', length: from.length });
    if (to) parts.push({ kind: 'insert', length: to.length });
  } else {
    const changes = diffChars(from, to, { maxEditLength: CHANGES_LIMIT }) ?? [
      { removed: true, added: false, value: from },
      { removed: false, added: true, value: to },
    ];
    for (const part of changes)
      parts.push({
        kind: part.added ? 'insert' : part.removed ? 'delete' : 'keep',
        length: part.value.length,
      });
  }
  if (end) parts.push({ kind: 'keep', length: end });
  return parts;
};

const slice = (runs: Run[], from: number, length: number): Run[] => {
  const result: Run[] = [];
  let at = 0;
  for (const run of runs) {
    const start = Math.max(from, at);
    const end = Math.min(from + length, at + run.length);
    if (start < end)
      result.push({
        insert:
          typeof run.insert === 'string'
            ? run.insert.slice(start - at, end - at)
            : run.insert,
        length: end - start,
        marks: run.marks,
      });
    at += run.length;
    if (at >= from + length) break;
  }
  return result;
};

const put = (text: Y.Text, index: number, runs: Run[]) => {
  for (const run of runs) {
    if (typeof run.insert === 'string')
      text.insert(index, run.insert, run.marks);
    else text.insertEmbed(index, run.insert, run.marks);
    index += run.length;
  }
  return index;
};

export const writeLeaves = (text: Y.Text, leaves: Leaf[]) => {
  const before = readRuns(text);
  const after = toRuns(leaves);
  if (isEqual(before, after)) return;

  // What stays, by where it is after the text has changed.
  const kept: { before: number; after: number; length: number }[] = [];
  let index = 0;
  let from = 0;
  for (const { kind, length } of compare(plain(before), plain(after))) {
    if (kind === 'delete') {
      text.delete(index, length);
      from += length;
    } else if (kind === 'insert') {
      index = put(text, index, slice(after, index, length));
    } else {
      kept.push({ before: from, after: index, length });
      from += length;
      index += length;
    }
  }

  for (const part of kept) {
    // Both sides are cut at the same places, then compared piece by piece.
    const old = slice(before, part.before, part.length);
    const now = slice(after, part.after, part.length);
    const cuts = new Set<number>();
    for (const runs of [old, now]) {
      let at = 0;
      for (const run of runs) cuts.add((at += run.length));
    }
    let at = 0;
    for (const cut of [...cuts].sort((a, b) => a - b)) {
      const [was] = slice(old, at, cut - at);
      const [is] = slice(now, at, cut - at);
      if (was && is) {
        if (typeof is.insert !== 'string' && !isEqual(was.insert, is.insert)) {
          text.delete(part.after + at, 1);
          put(text, part.after + at, [is]);
        } else {
          const changes: Attributes = {};
          for (const name of new Set([
            ...Object.keys(was.marks),
            ...Object.keys(is.marks),
          ]))
            if (!isEqual(was.marks[name], is.marks[name]))
              changes[name] = is.marks[name] ?? null;
          if (Object.keys(changes).length > 0)
            text.format(part.after + at, cut - at, changes);
        }
      }
      at = cut;
    }
  }
};
