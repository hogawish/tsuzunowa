import * as Y from 'yjs';

import { YDoc } from './index';

type Range = { client: number; clock: number; end: number };
/** A range, and the update it is from. */
type Owned = { clock: number; end: number; update: number; item?: Y.Item };

/** An edit that is gone although nobody chose to take it away. */
export type LostEdit = {
  /** Its place among the updates. */
  update: number;
  /**
   * The first update its writer did not know of that took it away. Null when
   * that cannot be told: what it was written on has not arrived, or was put
   * together with what took it away.
   */
  lostTo: number | null;
  /** The blocks or fields it is in. Null when that cannot be told. */
  keys: Set<string | null>;
  ranges: Range[];
};

/** What an edit itself brought and that is gone. */
export type LostPart = {
  key: string | null;
  text: string;
  /** Single values by the name each was under. */
  values: Record<string, unknown[]>;
};

export type LostView<T> = {
  /** The last of the edits this shows. */
  edit: LostEdit;
  keys: Set<string | null>;
  /**
   * Before the writer began, and as the writer saw it. Null when it can no
   * longer be shown where it was, and there are only the parts.
   */
  states: { before: T; written: T } | null;
  /** Of every edit this shows. */
  parts: LostPart[];
};

/** The block or the field among the names something is under. */
const keyOf = (names: string[]) => names[1] ?? names[0] ?? null;

/** What several devices make in the same way has an id above theirs. */
const isSharedId = (client: number) => client >= 2 ** 32;

const overlapping = (ranges: Owned[], clock: number, end: number) =>
  ranges.filter((range) => range.clock < end && range.end > clock);

/** Finds what holds a place, among ranges in the order of their start. */
class RangeIndex {
  private readonly clients = new Map<
    number,
    { ranges: Owned[]; ends: number[] }
  >();
  private readonly added = new Map<number, Owned[]>();

  public add(client: number, range: Owned) {
    const ranges = this.added.get(client);
    if (ranges) ranges.push(range);
    else this.added.set(client, [range]);
  }

  public find(client: number, clock: number, end = clock + 1): Owned[] {
    const { ranges, ends } = this.sorted(client);
    let low = 0;
    let high = ranges.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (ranges[middle]!.clock < end) low = middle + 1;
      else high = middle;
    }
    let first = low;
    // `ends` holds the furthest end so far: nothing before it reaches here.
    while (first > 0 && ends[first - 1]! > clock) first -= 1;
    return overlapping(ranges.slice(first, low), clock, end);
  }

  private sorted(client: number) {
    const known = this.clients.get(client);
    if (known) return known;
    const ranges = (this.added.get(client) ?? []).sort(
      (a, b) => a.clock - b.clock
    );
    let furthest = 0;
    const ends = ranges.map(({ end }) => (furthest = Math.max(furthest, end)));
    const result = { ranges, ends };
    this.clients.set(client, result);
    return result;
  }
}

const textOf = (content: Y.Item['content']): string => {
  if (content instanceof Y.ContentString) return content.str;
  if (content instanceof Y.ContentAny)
    return content.arr
      .filter((value): value is string => typeof value === 'string')
      .join('');
  return '';
};

/** How much of a text is not at the start or the end of the other one. */
export const missingLength = (text: string, other: string) => {
  const shorter = Math.min(text.length, other.length);
  let start = 0;
  while (start < shorter && text[start] === other[start]) start += 1;
  let end = 0;
  while (
    end < shorter - start &&
    text[text.length - 1 - end] === other[other.length - 1 - end]
  )
    end += 1;
  return text.length - start - end;
};

/** So much text has to go before it is worth to look at what there was. */
const removalStep = 100;
/** After so many updates others get their turn. */
const chunk = 250;

/**
 * The updates of one document in the order they arrived, with what one of
 * them took away from another that did not know of it.
 *
 * It only compares what `getObject` gives, so that it does not matter how a
 * text or a value is stored.
 */
export class UpdateLog {
  public readonly lost: LostEdit[];
  /** Updates that took away text, or the last of several that did. */
  public readonly removals: number[] = [];

  private readonly decoded: ReturnType<typeof Y.decodeUpdate>[];
  private readonly owners = new RangeIndex();
  private readonly deletions = new RangeIndex();
  private readonly bases = new Map<number, number[]>();
  // Without this what was deleted would no longer say where it was.
  private readonly doc = new Y.Doc({ gc: false });

  private constructor(
    private readonly updates: Uint8Array[],
    private readonly bodyId: string | undefined
  ) {
    this.decoded = updates.map((update) => Y.decodeUpdate(update));
    this.lost = [];
  }

  /** Give `bodyId` for a body, as for `YDoc`. */
  public static async read(
    updates: Uint8Array[],
    pause: () => Promise<void> = async () => {},
    bodyId?: string
  ): Promise<UpdateLog> {
    const log = new UpdateLog(updates, bodyId);
    await log.apply(pause);
    log.lost.push(...log.findLost());
    return log;
  }

  private async apply(pause: () => Promise<void>) {
    let removed = '';
    let added = '';
    this.doc.on('afterTransaction', (transaction: Y.Transaction) => {
      Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
        if (!(struct instanceof Y.Item)) return;
        const known = transaction.beforeState.get(struct.id.client) ?? 0;
        if (struct.id.clock < known) removed += textOf(struct.content);
      });
    });

    let gone = 0;
    for (const [index, { structs, ds }] of this.decoded.entries()) {
      for (const struct of structs) {
        if (!(struct instanceof Y.Item)) continue;
        const { client } = struct.id;
        const end = struct.id.clock + struct.length;
        // What came before is not brought again.
        const clock = Math.max(
          struct.id.clock,
          Y.getState(this.doc.store, client)
        );
        if (clock < end)
          this.owners.add(client, { clock, end, update: index, item: struct });
      }
      for (const [client, ranges] of ds.clients)
        for (const { clock, len } of ranges)
          this.deletions.add(client, {
            clock,
            end: clock + len,
            update: index,
          });

      removed = '';
      added = '';
      Y.applyUpdate(this.doc, this.updates[index]!);
      for (const struct of structs)
        if (struct instanceof Y.Item && !Y.isDeleted(ds, struct.id))
          added += textOf(struct.content);
      gone += missingLength(removed, added);
      if (gone >= removalStep) {
        this.removals.push(index);
        gone = 0;
      }
      if (index % chunk === chunk - 1) await pause();
    }
  }

  private findLost(): LostEdit[] {
    const lost: LostEdit[] = [];
    for (const [index, { structs }] of this.decoded.entries()) {
      const ranges: Range[] = [];
      const keys = new Set<string | null>();
      let isWaiting = false;
      const removers = new Set<number>();
      for (const struct of structs) {
        if (!(struct instanceof Y.Item)) continue;
        if (struct.content instanceof Y.ContentDeleted) continue;
        const { client, clock } = struct.id;
        for (const range of this.notDeleted(client, clock, struct.length)) {
          const [owner] = this.owners.find(client, range.clock, range.end);
          if (owner?.update !== index) continue;
          if (Y.getState(this.doc.store, client) < range.end) {
            isWaiting = true;
            ranges.push(range);
            keys.add(this.namesOf(struct).key);
            continue;
          }
          for (let at = range.clock; at < range.end; ) {
            const item = Y.getItem(this.doc.store, Y.createID(client, at));
            const end = Math.min(range.end, item.id.clock + item.length);
            if (item instanceof Y.Item && item.deleted) {
              ranges.push({ client, clock: at, end });
              keys.add(this.follow(item, at, removers));
            }
            at = end;
          }
        }
      }
      if (ranges.length === 0) continue;
      const known = isWaiting ? null : this.knownTo(index);
      const unknown = [...removers].filter((remover) => !known?.has(remover));
      lost.push({
        update: index,
        lostTo: isWaiting || unknown.length === 0 ? null : Math.min(...unknown),
        keys,
        ranges,
      });
    }
    return lost;
  }

  /** The parts of a range that no update says to delete. */
  private notDeleted(client: number, clock: number, length: number): Range[] {
    const end = clock + length;
    const result: Range[] = [];
    let at = clock;
    for (const range of this.deletions.find(client, clock, end)) {
      if (range.clock > at)
        result.push({ client, clock: at, end: range.clock });
      at = Math.max(at, range.end);
    }
    if (at < end) result.push({ client, clock: at, end });
    return result;
  }

  /** What an item is in, and every update that took any of that away. */
  private follow(item: Y.Item, clock: number, removers: Set<number>) {
    const names: string[] = [];
    let current: Y.Item | null = item;
    let at = clock;
    while (current) {
      for (const { update } of this.deletions.find(current.id.client, at))
        removers.add(update);
      if (current.parentSub !== null) {
        names.unshift(current.parentSub);
        // Of several values under one name only the last one is shown.
        for (let next = current.right; next; next = next.right)
          for (const { update } of this.owners.find(
            next.id.client,
            next.id.clock
          ))
            removers.add(update);
      }
      const parent: Y.Item['parent'] = current.parent;
      current = parent instanceof Y.AbstractType ? parent._item : null;
      if (current) at = current.id.clock;
    }
    return keyOf(names);
  }

  /** The updates this one was written on, and itself. */
  private knownTo(index: number): Set<number> {
    const known = new Set([index]);
    // A set goes on to what is added to it on the way.
    for (const update of known)
      for (const base of this.basesOf(update))
        if (base < index) known.add(base);
    return known;
  }

  private basesOf(index: number): number[] {
    const kept = this.bases.get(index);
    if (kept) return kept;
    const bases = new Set<number>();
    const { structs, ds } = this.decoded[index]!;
    // Several devices can each have made the same thing. One that brings it
    // along did not get it from the update that was first.
    const madeAlike = new Set(
      structs.map(({ id }) => id.client).filter(isSharedId)
    );
    const add = (client: number, clock: number, end?: number) => {
      if (madeAlike.has(client)) return;
      for (const { update } of this.owners.find(client, clock, end))
        bases.add(update);
    };
    for (const struct of structs) {
      if (struct.id.clock > 0) add(struct.id.client, struct.id.clock - 1);
      if (!(struct instanceof Y.Item)) continue;
      const { origin, rightOrigin } = struct;
      const parent = struct.parent as unknown;
      for (const id of [origin, rightOrigin, parent])
        if (id instanceof Y.ID) add(id.client, id.clock);
    }
    for (const [client, ranges] of ds.clients)
      for (const { clock, len } of ranges) add(client, clock, clock + len);
    const result = [...bases];
    this.bases.set(index, result);
    return result;
  }

  /**
   * The names something is under, read from the updates alone, as far as they
   * are there: an update leaves them out where what it follows has the same.
   */
  private namesOf(struct: Y.Item): { key: string | null; name: string } {
    const itemAt = ({ client, clock }: Y.ID) =>
      this.owners.find(client, clock)[0]?.item;
    const names: string[] = [];
    let current: Y.Item | undefined = struct;
    while (current) {
      const near: Y.ID | null = current.origin ?? current.rightOrigin;
      const parent = current.parent as unknown;
      if (parent === null) {
        current = near ? itemAt(near) : undefined;
        continue;
      }
      if (current.parentSub !== null) names.unshift(current.parentSub);
      if (typeof parent === 'string')
        return { key: keyOf(names), name: names.at(-1) ?? '' };
      current = parent instanceof Y.ID ? itemAt(parent) : undefined;
    }
    return { key: null, name: names.at(-1) ?? '' };
  }

  private partsOf({ update, ranges }: LostEdit): LostPart[] {
    const parts = new Map<string | null, LostPart>();
    for (const struct of this.decoded[update]!.structs) {
      if (!(struct instanceof Y.Item)) continue;
      const { content, id } = struct;
      const isText = content instanceof Y.ContentString;
      if (!isText && !(content instanceof Y.ContentAny)) continue;
      const gone = ranges.filter(
        (range) =>
          range.client === id.client &&
          range.clock < id.clock + struct.length &&
          range.end > id.clock
      );
      if (gone.length === 0) continue;
      const { key, name } = this.namesOf(struct);
      const part = parts.get(key) ?? { key, text: '', values: {} };
      parts.set(key, part);
      const slice = <T extends { slice(from: number, to: number): T }>(
        all: T,
        { clock, end }: Range
      ) => all.slice(Math.max(0, clock - id.clock), end - id.clock);
      for (const range of gone) {
        if (isText) {
          part.text += slice(content.str, range);
          continue;
        }
        const values: unknown[] = slice(content.arr, range);
        // Text that is stored as a value, such as in a list of leaves.
        if (name === 'text') part.text += values.join('');
        else (part.values[name] ??= []).push(...values);
      }
    }
    return [...parts.values()];
  }

  /**
   * What was written in each of these groups of lost edits. An edit another
   * one of its group goes on from is shown with that one.
   */
  public async readLost<T>(
    groups: LostEdit[][],
    pause: () => Promise<void> = async () => {}
  ): Promise<LostView<T>[][]> {
    type Open = {
      edit: LostEdit;
      group: number;
      known: Set<number>;
      /** Where the edits of the group it goes on from begin. */
      first: number;
    };
    const open = groups.flatMap((edits, group) =>
      edits.map((edit): Open => {
        const known = this.knownTo(edit.update);
        const first = edits.find(({ update }) => known.has(update)) ?? edit;
        return { edit, group, known, first: first.update };
      })
    );
    const views = groups.map(() => new Map<LostEdit, LostView<T>>());
    const covered = groups.map(() => new Set<LostEdit>());
    const addView = ({ edit, group }: Open) => {
      const view: LostView<T> = {
        edit,
        keys: new Set(edit.keys),
        states: null,
        parts: this.partsOf(edit),
      };
      views[group]!.set(edit, view);
      return view;
    };

    const lostAt = new Map<number, Open[]>();
    const earlier = new Map<number, T | null>();
    // The last ones first: they show what those before them wrote.
    for (const one of open.reverse()) {
      const { lostTo } = one.edit;
      if (lostTo === null) {
        addView(one);
        continue;
      }
      lostAt.set(lostTo, [...(lostAt.get(lostTo) ?? []), one]);
      if (one.first < lostTo) earlier.set(one.first, null);
    }
    // Each state is used right where it comes up. A long document has too many
    // of them to keep.
    const show = async (at: number, now: YDoc) => {
      if (earlier.has(at)) earlier.set(at, now.getObject<T>());
      let state: Uint8Array | undefined;
      for (const one of lostAt.get(at) ?? []) {
        const { edit, group, known, first } = one;
        if (covered[group]!.has(edit)) continue;
        await pause();
        const view = addView(one);
        state ??= now.getState();
        const doc = new YDoc(state, this.bodyId);
        const since = [...known].filter((update) => update >= at);
        for (const update of since.sort((a, b) => a - b))
          doc.applyUpdate(this.updates[update]!);
        const holds = ({ ranges }: LostEdit) =>
          ranges.every((range) => doc.holds(range));
        if (!holds(edit)) continue;
        view.states = {
          before: first < at ? earlier.get(first)! : now.getObject<T>(),
          written: doc.getObject<T>(),
        };
        for (const other of groups[group]!.filter(holds)) {
          covered[group]!.add(other);
          views[group]!.delete(other);
          if (other !== edit) view.parts.push(...this.partsOf(other));
          for (const key of other.keys) view.keys.add(key);
        }
        views[group]!.set(edit, view);
      }
    };
    await this.replay([...lostAt.keys(), ...earlier.keys()], show, pause);
    return groups.map((edits, group) =>
      edits.flatMap((edit) => views[group]!.get(edit) ?? [])
    );
  }

  /** Shows the document as it was before each of these updates. */
  public async replay(
    points: number[],
    show: (at: number, doc: YDoc) => void | Promise<void>,
    pause: () => Promise<void> = async () => {}
  ): Promise<void> {
    const wanted = new Set(points);
    const last = Math.max(-1, ...wanted);
    const doc = new YDoc(null, this.bodyId);
    for (let index = 0; index <= last; index += 1) {
      if (wanted.has(index)) await show(index, doc);
      if (index < this.updates.length) doc.applyUpdate(this.updates[index]!);
      if (index % chunk === chunk - 1) await pause();
    }
  }
}
