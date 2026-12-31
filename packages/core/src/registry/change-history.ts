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
  // What somebody wrote and lost to an edit that did not know of it. `before`
  // is null when it can no longer be told what there was.
  | { kind: 'lost-name'; before: string | null; after: string }
  | {
      kind: 'lost-field';
      fieldId: string;
      before: HistoryCell | null;
      after: HistoryCell;
    }
  | { kind: 'lost-body'; range: HistoryLostRange; changes: number }
  /** It cannot be told where this was. */
  | { kind: 'lost-text'; text: string }
);

/** The body revisions right before and right after what an entry tells of. */
export type HistoryBodyRange = { from: string; to: string };

/** The first and the last of the edits of one person that were lost. */
export type HistoryLostRange = { lostFrom: string; lostTo: string };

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
