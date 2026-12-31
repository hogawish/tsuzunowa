import type { FieldValue } from '@colanode/core/registry/nodes/field-value';

/**
 * What a cell held, under the ID of the column's type it was held in. Empty
 * when the cell was.
 */
export type HistoryCell = Record<string, FieldValue>;

export type HistoryEntry = {
  /** Sorts the entries by time. The list goes on after any of them. */
  id: string;
  at: string;
  userIds: string[];
} & (
  | { kind: 'name'; before: string; after: string }
  | { kind: 'field'; fieldId: string; before: HistoryCell; after: HistoryCell }
  | { kind: 'body'; range: HistoryBodyRange; changes: number }
);

/** The body revisions right before and right after what an entry tells of. */
export type HistoryBodyRange = { from: string; to: string };

export type HistoryResponse = {
  entries: HistoryEntry[];
  nextCursor: string | null;
};

export type HistoryBlock = {
  type: string;
  text: string;
};

export type HistoryBodyChange = {
  id: string;
  kind: 'added' | 'removed' | 'changed' | 'moved';
  before: HistoryBlock | null;
  after: HistoryBlock | null;
};

export type HistoryBodyResponse = { changes: HistoryBodyChange[] };
