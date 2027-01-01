// Edits that are gone although nobody chose to take them away: two people
// wrote in one place at once, somebody wrote in what another had deleted, or
// what an edit was made on has never arrived.
import { setImmediate } from 'node:timers/promises';

import type { Kysely } from 'kysely';

import {
  compareString,
  EditorNodeTypes,
  generateFractionalIndex,
  generateId,
  IdType,
  type Block,
  type DocumentContent,
  type HistoryBodyChange,
} from '@colanode/core';
import {
  missingLength,
  UpdateLog,
  type LostEdit,
  type LostView,
} from '@colanode/crdt';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  blockText,
  compareDocumentBodies,
  restoreBlocks,
} from '@colanode/server/lib/body-restore';
import { updateReceivedAt } from '@colanode/server/lib/document-history-retention';

type Blocks = Record<string, Block>;

export type StoredUpdate = {
  id: string;
  revision: string;
  data: Uint8Array;
  created_at: Date;
  created_by: string;
  received_at: Date;
};

export type LostGroup = {
  key: string | null;
  edits: LostEdit[];
  last: StoredUpdate;
};

/** Edits of one person within this time are one entry of the history. */
export const groupWindow = 5 * 60_000;

/** Reading thousands of updates must not hold up what others ask for. */
const pause = () => setImmediate();

const inOrder = (updates: StoredUpdate[]) =>
  updates.sort((a, b) => (BigInt(a.revision) < BigInt(b.revision) ? -1 : 1));

/**
 * The updates of a page or row, or of its body, as far as they tell a history.
 * Those from before `cutoff` only say what there was: merging gives them a
 * later revision, so they do not come in order and stand first.
 */
export class StoredHistory {
  private log: Promise<UpdateLog> | undefined;

  private constructor(
    public readonly updates: StoredUpdate[],
    /** The first one from after the cutoff. */
    public readonly start: number,
    /** The page or row whose body it is, if it is that of a body. */
    public readonly bodyId: string | undefined
  ) {}

  private static of(updates: StoredUpdate[], cutoff: Date, bodyId?: string) {
    const old = updates.filter((update) => update.received_at <= cutoff);
    const recent = updates.filter((update) => update.received_at > cutoff);
    return new StoredHistory(
      [...inOrder(old), ...inOrder(recent)],
      old.length,
      bodyId
    );
  }

  public static async read(
    db: Kysely<DatabaseSchema>,
    kind: 'node' | 'document',
    id: string,
    cutoff: Date
  ) {
    const columns = [
      'id',
      'revision',
      'data',
      'created_at',
      'created_by',
    ] as const;
    const received = updateReceivedAt.as('received_at');
    const updates =
      kind === 'node'
        ? await db
            .selectFrom('node_updates')
            .select([...columns, received])
            .where('node_id', '=', id)
            .execute()
        : await db
            .selectFrom('document_updates')
            .select([...columns, received])
            .where('document_id', '=', id)
            .execute();
    return StoredHistory.of(
      updates,
      cutoff,
      kind === 'document' ? id : undefined
    );
  }

  public readLog() {
    this.log ??= UpdateLog.read(
      this.updates.map(({ data }) => data),
      pause,
      this.bodyId
    );
    return this.log;
  }

  /** The lost edits of each person, those of a few minutes together. */
  public async lostGroups(
    keysOf: (edit: LostEdit) => Iterable<string | null> = () => [null]
  ): Promise<LostGroup[]> {
    const { lost } = await this.readLog();
    const groups: LostGroup[] = [];
    const open = new Map<string, { group: LostGroup; start: number }>();
    for (const edit of lost) {
      if (edit.update < this.start) continue;
      const last = this.updates[edit.update]!;
      const time = last.created_at.getTime();
      for (const key of keysOf(edit)) {
        const place = JSON.stringify([last.created_by, key]);
        const known = open.get(place);
        if (known && Math.abs(time - known.start) <= groupWindow) {
          known.group.edits.push(edit);
          known.group.last = last;
          continue;
        }
        const group = { key, edits: [edit], last };
        groups.push(group);
        open.set(place, { group, start: time });
      }
    }
    return groups;
  }

  /** The lost edits of one entry, as they are by now. */
  public async lostBetween(from: string, to: string): Promise<LostEdit[]> {
    const { lost } = await this.readLog();
    const first = this.updates.findIndex(({ id }) => id === from);
    const last = this.updates.findIndex(({ id }) => id === to);
    if (first < this.start || last < first) return [];
    const by = this.updates[last]!.created_by;
    return lost.filter(
      ({ update }) =>
        update >= first &&
        update <= last &&
        this.updates[update]!.created_by === by
    );
  }

  public async readLost<T>(groups: LostEdit[][]): Promise<LostView<T>[][]> {
    const log = await this.readLog();
    return log.readLost<T>(groups, pause);
  }

  /** Shows what there was before each of these updates. */
  public async replay<T>(points: number[], show: (at: number, was: T) => void) {
    const log = await this.readLog();
    await log.replay(points, (at, doc) => show(at, doc.getObject<T>()), pause);
  }
}

type LostBody = {
  blocks: Map<string, { before: Block | undefined; written: Block }>;
  /** Text that can no longer be shown where it was, by its block. */
  texts: Map<string | null, string>;
};

/** What was lost of a body and is not in it in another way. */
export const readLostBody = (
  views: LostView<DocumentContent>[],
  now: Blocks
): LostBody => {
  const texts = new Set(Object.values(now).map(blockText));
  const isThere = (id: string | null, text: string) =>
    texts.has(text) || !!(id && now[id] && blockText(now[id]).includes(text));

  const lost: LostBody = { blocks: new Map(), texts: new Map() };
  for (const { keys, states, parts } of views) {
    if (!states) {
      for (const { key, text: known, values } of parts) {
        // Which part of a block a value was cannot be told without its base.
        const nameless = (values[''] ?? []).filter(
          (value) => typeof value === 'string' && !typeNames.has(value)
        );
        const text = known || nameless.join(' ');
        if (text) lost.texts.set(key, (lost.texts.get(key) ?? '') + text);
      }
      continue;
    }
    for (const id of keys) {
      const written = id && states.written.blocks?.[id];
      // Marks and places change without anything written being lost.
      const isWritten = parts.some(
        ({ key, text, values }) => key === id && (text || values.id)
      );
      if (!written || !isWritten) continue;
      const known = lost.blocks.get(id);
      const before = known ? known.before : states.before.blocks?.[id];
      lost.blocks.set(id, { before, written });
    }
  }
  for (const [id, { written }] of lost.blocks) {
    const text = blockText(written);
    if (text ? isThere(id, text) : now[id] || emptyTypes.has(written.type))
      lost.blocks.delete(id);
  }
  for (const [id, text] of lost.texts)
    if (!text.trim() || isThere(id, text)) lost.texts.delete(id);
  return lost;
};

const typeNames = new Set<unknown>(Object.values(EditorNodeTypes));

/** Without text there is nothing in these to miss. */
const emptyTypes = new Set<string>([
  EditorNodeTypes.Paragraph,
  EditorNodeTypes.Heading1,
  EditorNodeTypes.Heading2,
  EditorNodeTypes.Heading3,
  EditorNodeTypes.CodeBlock,
]);

export const describeLostBody = ({
  blocks,
  texts,
}: LostBody): HistoryBodyChange[] => {
  const before: Blocks = {};
  const written: Blocks = {};
  for (const [id, block] of blocks) {
    if (block.before) before[id] = block.before;
    written[id] = block.written;
  }
  return [
    ...compareDocumentBodies(
      { type: 'rich_text', blocks: before },
      { type: 'rich_text', blocks: written }
    ),
    ...[...texts].map(
      ([id, text]): HistoryBodyChange => ({
        id: `${id ?? ''}.text`,
        kind: 'added',
        before: null,
        after: { type: EditorNodeTypes.Paragraph, text },
      })
    ),
  ];
};

/**
 * Puts back what was lost and takes nothing away: where somebody else has
 * written since, it goes below.
 */
export const restoreLostBody = (
  documentId: string,
  now: Blocks,
  { blocks, texts }: LostBody
): Blocks => {
  const before: Blocks = {};
  const after: Blocks = {};
  const addBelow = (
    block: Omit<Block, 'id' | 'parentId' | 'index'>,
    id: string | null
  ) => {
    const above = id ? now[id] : undefined;
    const last = Object.values(now)
      .filter(({ parentId }) => parentId === documentId)
      .map(({ index }) => index)
      .sort(compareString)
      .at(-1);
    const added = generateId(IdType.Block);
    before[added] = {
      ...block,
      id: added,
      parentId: above?.parentId ?? documentId,
      index: above?.index ?? last ?? generateFractionalIndex(null, null),
    };
  };
  for (const [id, { before: was, written }] of blocks) {
    const current = now[id];
    const isUntouched =
      !current ||
      (was &&
        !compareDocumentBodies(
          { type: 'rich_text', blocks: { [id]: was } },
          { type: 'rich_text', blocks: { [id]: current } }
        ).length);
    if (!isUntouched) {
      addBelow(written, id);
      continue;
    }
    before[id] = written;
    if (current) after[id] = current;
  }
  for (const [id, text] of texts)
    addBelow(
      { type: EditorNodeTypes.Paragraph, content: [{ type: 'text', text }] },
      id
    );
  return restoreBlocks(documentId, now, before, after);
};

/** How much text is in none of the two ends of an entry. */
export const hiddenText = (
  state: Blocks,
  before: Blocks,
  after: Blocks
): number => {
  const shown = new Set(
    [...Object.values(before), ...Object.values(after)].map(blockText)
  );
  let hidden = 0;
  for (const [id, block] of Object.entries(state)) {
    const text = blockText(block);
    if (!text || shown.has(text)) continue;
    const missing = [before[id], after[id]].map((other) =>
      missingLength(text, other ? blockText(other) : '')
    );
    hidden += Math.min(...missing);
  }
  return hidden;
};

export const textLength = (blocks: Blocks) =>
  Object.values(blocks).reduce(
    (sum, block) => sum + blockText(block).length,
    0
  );
