import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import {
  recordAttributesSchema,
  richTextContentSchema,
  type DocumentContent,
  type RecordAttributes,
} from '@colanode/core';

import { mergeUpdates, UpdateLog, YDoc } from './index';

const line = (id: string, text: string) => ({
  id,
  type: 'paragraph',
  parentId: 'page',
  index: `a${id}`,
  content: [{ type: 'text', text }],
});
const body = (...lines: ReturnType<typeof line>[]): DocumentContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(lines.map((one) => [one.id, one])),
});
const write = (state: Uint8Array | undefined, content: DocumentContent) =>
  new YDoc(state).update(richTextContentSchema, content)!;

/**
 * As devices wrote while the text of a block was a list, of which one person's
 * edit replaced another's. Such edits stay in the history.
 */
const writeOlder = (
  state: Uint8Array | undefined,
  { blocks }: DocumentContent
) => {
  const doc = new Y.Doc();
  if (state) Y.applyUpdate(doc, state);
  const known = Y.encodeStateVector(doc);
  const root = doc.getMap('object');
  doc.transact(() => {
    if (!root.has('blocks')) {
      root.set('type', 'rich_text');
      root.set('blocks', new Y.Map());
    }
    const stored = root.get('blocks') as Y.Map<Y.Map<unknown>>;
    for (const id of [...stored.keys()]) if (!blocks[id]) stored.delete(id);
    for (const [id, { content, ...values }] of Object.entries(blocks)) {
      const text = content![0]!.text;
      const block = stored.get(id);
      if (block) {
        const [leaf] = (block.get('content') as Y.Array<Y.Map<unknown>>) ?? [];
        if (leaf?.get('text') === text) continue;
      } else stored.set(id, new Y.Map(Object.entries(values)));
      const leaf = new Y.Map(Object.entries({ type: 'text', text }));
      stored.get(id)!.set('content', Y.Array.from([leaf]));
    }
  });
  return Y.encodeStateAsUpdate(doc, known);
};

/** What the lost edits wrote, as their writers saw it or in words alone. */
const readLost = async (updates: Uint8Array[]) => {
  const log = await UpdateLog.read(updates);
  const views = await log.readLost<DocumentContent>(
    log.lost.map((edit) => [edit])
  );
  return views
    .flat()
    .map(({ keys, states, parts }) =>
      states
        ? [...keys].flatMap(
            (key) =>
              states.written.blocks[key!]?.content?.map(({ text }) => text) ??
              []
          )
        : parts.map(({ text, values }) => text || values[''])
    );
};

// Which of two edits stays is up to chance.
const often = async (run: () => Promise<void>) => {
  for (let at = 0; at < 20; at += 1) await run();
};

describe('what is lost among the updates of a document', () => {
  it('finds the text of two who wrote in one place at once', () =>
    often(async () => {
      for (const before of [body(line('1', 'hello')), null]) {
        const base = before && writeOlder(undefined, before);
        const wrote = ['one hello', 'hello two'];
        const updates = wrote.map((text) =>
          writeOlder(base ?? undefined, body(line('1', text)))
        );
        const all = base ? [base, ...updates] : updates;
        const now = new YDoc(all).getObject<DocumentContent>();
        const kept = now.blocks['1']!.content![0]!.text!;
        expect(await readLost(all)).toEqual([
          [wrote.find((text) => text !== kept)],
        ]);
      }
    }));

  it('does not take what two made alike for one knowing the other', () =>
    often(async () => {
      const [first, second] = ['one', 'two'].map((text) =>
        write(undefined, body(line('1', text)))
      );
      const log = await UpdateLog.read([first!, second!]);
      const [views] = await log.readLost<DocumentContent>([log.lost]);
      const [view] = views!;
      expect(view!.states?.written.blocks['1']?.content).toEqual([
        { type: 'text', text: view!.edit.update === 0 ? 'one' : 'two' },
      ]);
    }));

  it('tells a loss from a deletion', () =>
    often(async () => {
      const base = writeOlder(
        undefined,
        body(line('1', 'one'), line('2', 'two'))
      );
      const deleted = writeOlder(base, body(line('1', 'one')));
      const written = writeOlder(
        base,
        body(line('1', 'one'), line('2', 'two!'))
      );
      for (const updates of [
        [base, deleted, written],
        [base, written, deleted],
      ])
        expect(await readLost(updates)).toEqual([['two!']]);

      const knowing = writeOlder(
        mergeUpdates([base, written]),
        body(line('1', 'one'))
      );
      expect(await readLost([base, written, knowing])).toEqual([]);
    }));

  it('still has the words after what was there is merged', async () => {
    const base = writeOlder(
      undefined,
      body(line('1', 'one'), line('2', 'two'))
    );
    const deleted = writeOlder(base, body(line('1', 'one')));
    const written = writeOlder(base, body(line('1', 'one'), line('2', 'two!')));
    expect(await readLost([mergeUpdates([base, deleted]), written])).toEqual([
      ['two!'],
    ]);
  });

  it('finds what waits for an edit that has not arrived', async () => {
    const base = writeOlder(undefined, body(line('1', 'one')));
    const first = writeOlder(base, body(line('1', 'one'), line('2', 'two')));
    const next = writeOlder(
      mergeUpdates([base, first]),
      body(line('1', 'one'), line('2', 'two!'))
    );
    expect(await readLost([base, next])).toEqual([['two!']]);
    expect(await readLost([base, next, first])).toEqual([]);
  });

  it('finds a value and a name', () =>
    often(async () => {
      const record = (name: string, value?: number): RecordAttributes => ({
        type: 'record',
        name,
        parentId: 'database',
        databaseId: 'database',
        fields: value ? { take: { type: 'number', value } } : {},
      });
      const base = new YDoc().update(recordAttributesSchema, record('cut'))!;
      const updates = [1, 2].map(
        (value) =>
          new YDoc(base).update(
            recordAttributesSchema,
            record(`cut ${value}`, value)
          )!
      );
      const log = await UpdateLog.read([base, ...updates]);
      const [views] = await log.readLost<RecordAttributes>([log.lost]);
      const found = [
        new YDoc([base, ...updates]).getObject<RecordAttributes>(),
        ...views!.map(({ states }) => states!.written),
      ];
      expect(new Set(found.map(({ name }) => name))).toContain('cut 1');
      expect(new Set(found.map(({ name }) => name))).toContain('cut 2');
      const takes = found.map(({ fields }) => fields.take?.value);
      expect(takes).toEqual(expect.arrayContaining([1, 2]));
    }));
});
