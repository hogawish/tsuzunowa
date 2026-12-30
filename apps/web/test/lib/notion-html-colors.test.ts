import { getSchema, type JSONContent } from '@tiptap/core';
import { Bold } from '@tiptap/extension-bold';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { strToU8, zipSync } from 'fflate';
import { expect, it, vi } from 'vitest';

import { buildEditorContent } from '@colanode/client/lib';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  BoldMark,
  ItalicMark,
  StrikethroughMark,
  UnderlineMark,
} from '@colanode/ui/editor/extensions';
import { CodeMark } from '@colanode/ui/editor/extensions/code';
import { ColorMark } from '@colanode/ui/editor/extensions/color';
import { HighlightMark } from '@colanode/ui/editor/extensions/highlight';
import { LinkMark } from '@colanode/ui/editor/extensions/link';
import {
  importNotionPlan,
  previewNotionZip,
} from '@colanode/ui/lib/notion-import';

// The class names of current Notion HTML exports, around invented text.
const PAGE = 'Page ' + '1'.repeat(32) + '.html';
const read = (content: string) => {
  const plan = previewNotionZip(zipSync({ [PAGE]: strToU8(content) }));
  return { ...plan, body: plan.items[0]!.body };
};
const texts = (blocks: JSONContent[]): JSONContent[] =>
  blocks.flatMap((block) =>
    block.type === 'text' ? [block] : texts(block.content ?? [])
  );
const marksOf = (blocks: JSONContent[], text: string) =>
  texts(blocks).find((node) => node.text === text)?.marks ?? [];
const color = (value: string) => ({ type: 'color', attrs: { color: value } });
const highlight = (value: string) => ({
  type: 'highlight',
  attrs: { highlight: value },
});

it('preserves actual color and highlight attributes through import and CRDT reload', async () => {
  const plan = read(
    '<p><mark class="highlight-teal">Green</mark><mark class="highlight-yellow_background">Yellow</mark><mark class="highlight-red"><mark class="highlight-blue_background"><mark class="highlight-default_background">Reset background</mark></mark></mark></p><p><b><code>Bold outside</code></b><code><b>Bold inside</b></code><code><a href="https://example.com/target">Linked inside</a></code><a href="https://example.com/target"><code>Linked outside</code></a><code><code>Nested code</code></code></p>'
  );
  const schema = getSchema([
    Document,
    Paragraph,
    Text,
    ColorMark,
    HighlightMark,
    CodeMark,
    Bold,
    LinkMark,
  ]);
  schema.nodeFromJSON({ type: 'doc', content: plan.body }).check();
  const inputs: Record<string, unknown>[] = [];
  vi.stubGlobal('colanode', {
    executeMutation: vi.fn(async (input: Record<string, unknown>) => {
      inputs.push(input);
      return { success: true, output: {} };
    }),
  });
  try {
    await importNotionPlan(plan, {
      parentId: 'parent',
      workspaceId: 'ws',
      userId: 'user',
    });
    const update = inputs.find((input) => input.type === 'document.update')!;
    const content = richTextContentSchema.parse(
      new YDoc(update.update as string).getObject()
    );
    const reloaded = buildEditorContent(update.documentId as string, content);
    expect(() => schema.nodeFromJSON(reloaded).check()).not.toThrow();
    expect(marksOf(reloaded.content!, 'Green')).toEqual([color('green')]);
    expect(marksOf(reloaded.content!, 'Yellow')).toEqual([highlight('yellow')]);
    expect(marksOf(reloaded.content!, 'Reset background')).toEqual([
      color('red'),
    ]);
    for (const value of ['Bold outside', 'Bold inside', 'Nested code'])
      expect(marksOf(reloaded.content!, value)).toEqual([{ type: 'code' }]);
    for (const value of ['Linked inside', 'Linked outside'])
      expect(marksOf(reloaded.content!, value)).toEqual([
        { type: 'link', attrs: { href: 'https://example.com/target' } },
      ]);
    expect(
      plan.warnings.some((warning) => warning.includes('formatting'))
    ).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reads the text and background colors of marks, and calls teal green', () => {
  const { body } = read(
    '<p>plain <mark class="highlight-red">red</mark> <mark class="highlight-teal">green</mark> <mark class="highlight-yellow_background">yellow</mark> <mark class="highlight-teal_background"><strong>both</strong></mark></p>'
  );
  expect(body).toHaveLength(1);
  expect(marksOf(body, 'plain ')).toEqual([]);
  expect(marksOf(body, 'red')).toEqual([color('red')]);
  expect(marksOf(body, 'green')).toEqual([color('green')]);
  expect(marksOf(body, 'yellow')).toEqual([highlight('yellow')]);
  expect(marksOf(body, 'both')).toEqual([highlight('green'), { type: 'bold' }]);
});

it('combines nested marks and lets the inner color win', () => {
  const { body } = read(
    '<p><mark class="highlight-red"><mark class="highlight-blue_background">two</mark><mark class="highlight-blue">inner</mark><mark class="highlight-default">none</mark></mark></p>'
  );
  expect(marksOf(body, 'two')).toEqual([color('red'), highlight('blue')]);
  expect(marksOf(body, 'inner')).toEqual([color('blue')]);
  expect(marksOf(body, 'none')).toEqual([]);
});

it('an explicit default background removes only inherited highlighting', () => {
  const { body } = read(
    '<p><mark class="highlight-red"><mark class="highlight-blue_background">both<mark class="highlight-default_background">no background</mark></mark></mark></p>'
  );
  expect(marksOf(body, 'both')).toEqual([color('red'), highlight('blue')]);
  expect(marksOf(body, 'no background')).toEqual([color('red')]);
});

it('keeps a line with a colored word whole in lists, cells and quotes', () => {
  const line = 'one <mark class="highlight-red">two</mark> three';
  const { body } = read(
    `<ul><li>${line}</li></ul><table><tbody><tr><td>${line}</td></tr></tbody></table><blockquote>${line}</blockquote>`
  );
  const lines = [
    body[0]!.content![0]!,
    body[1]!.content![0]!.content![0]!.type === 'tableCell'
      ? body[1]!.content![0]!.content![0]!
      : body[1]!.content![0]!.content![0]!.content![0]!,
    body[2]!,
  ];
  for (const holder of lines) {
    expect(holder.content).toHaveLength(1);
    expect(holder.content![0]!.content?.map((node) => node.text)).toEqual([
      'one ',
      'two',
      ' three',
    ]);
    expect(marksOf([holder], 'two')).toEqual([color('red')]);
  }
});

it('gives blocks the background the editor names, on the block that shows it', () => {
  const { body } = read(
    '<p class="block-color-teal_background">p</p><h2 class="block-color-teal_background">h</h2><pre class="code block-color-teal_background"><code>c</code></pre><details class="block-color-teal_background"><summary>t</summary><p>child</p></details><ul class="bulleted_list block-color-teal_background"><li>l</li></ul><blockquote class="block-color-gray_background">q</blockquote><h4 class="block-color-yellow_background">h4</h4><table><tbody><tr><th class="block-color-gray_background">a</th><td class="block-color-teal_background">b</td></tr></tbody></table>'
  );
  expect(body.slice(0, 4).map((block) => block.attrs?.blockBackground)).toEqual(
    ['green', 'green', 'green', 'green']
  );
  expect(body[3]!.content![1]!.attrs?.blockBackground).toBeUndefined();
  // Adjacent lists are joined, so the color belongs to the item.
  expect(body[4]!.attrs?.blockBackground).toBeUndefined();
  expect(body[4]!.content![0]!.attrs?.blockBackground).toBe('green');
  expect(body[5]!.attrs?.blockBackground).toBe('gray');
  expect(body[6]!.attrs?.blockBackground).toBe('yellow');
  const cells: JSONContent[] = [];
  const visit = (node: JSONContent) => {
    if (/^table(Cell|Header)$/.test(node.type ?? '')) cells.push(node);
    node.content?.forEach(visit);
  };
  visit(body[7]!);
  expect(cells.map((cell) => cell.attrs?.backgroundColor)).toEqual([
    'gray',
    'green',
  ]);
});

it('stores no color for a default background', () => {
  const { body } = read(
    '<p class="block-color-default_background">p</p><pre class="block-color-default_background"><code>c</code></pre><ul class="block-color-default_background"><li>l</li></ul>'
  );
  expect(JSON.stringify(body)).not.toContain('default');
  expect(JSON.stringify(body)).not.toContain('blockBackground');
});

it('applies the text color of a block to the text it holds', () => {
  const { body, calloutDifferences } = read(
    '<p class="block-color-teal">p <mark class="highlight-blue">own</mark><mark class="highlight-default">none</mark></p><details class="block-color-red"><summary>title</summary><ul><li>item</li></ul><p class="block-color-gray">gray</p><pre><code>code</code></pre></details><p>after</p>'
  );
  expect(marksOf(body, 'p ')).toEqual([color('green')]);
  expect(marksOf(body, 'own')).toEqual([color('blue')]);
  expect(marksOf(body, 'none')).toEqual([]);
  expect(marksOf(body, 'title')).toEqual([color('red')]);
  expect(marksOf(body, 'item')).toEqual([color('red')]);
  expect(marksOf(body, 'gray')).toEqual([color('gray')]);
  expect(marksOf(body, 'code')).toEqual([]);
  expect(marksOf(body, 'after')).toEqual([]);
  expect(calloutDifferences ?? []).toEqual([]);
});

it('keeps brown, and the color put on inline code', () => {
  const { body, warnings } = read(
    '<p><mark class="highlight-brown">brown</mark><mark class="highlight-brown_background">under</mark><mark class="highlight-red"><code>code</code><mark class="highlight-brown">inner brown</mark></mark></p><p class="block-color-brown_background">block</p>'
  );
  expect(marksOf(body, 'brown')).toEqual([color('brown')]);
  expect(marksOf(body, 'under')).toEqual([highlight('brown')]);
  expect(marksOf(body, 'inner brown')).toEqual([color('brown')]);
  expect(marksOf(body, 'code')).toEqual([{ type: 'code' }, color('red')]);
  expect(body[1]!.attrs?.blockBackground).toBe('brown');
  expect(warnings.filter((text) => /color|code/.test(text))).toEqual([]);
  const schema = getSchema([
    Document,
    Paragraph,
    Text,
    ColorMark,
    HighlightMark,
    CodeMark,
  ]);
  expect(() =>
    schema.nodeFromJSON({ type: 'doc', content: body }).check()
  ).not.toThrow();
});

it('lets inline code stand with colors and with nothing else', () => {
  const { marks } = getSchema([
    Document,
    Paragraph,
    Text,
    BoldMark,
    ItalicMark,
    StrikethroughMark,
    UnderlineMark,
    LinkMark,
    ColorMark,
    HighlightMark,
    CodeMark,
  ]);
  const code = [marks.code!.create()];
  const beside = (name: string, attrs?: object) =>
    marks[name]!.create(attrs)
      .addToSet(code)
      .map(({ type }) => type.name)
      .sort();
  expect(beside('color', { color: 'brown' })).toEqual(['code', 'color']);
  expect(beside('highlight', { highlight: 'brown' })).toEqual([
    'code',
    'highlight',
  ]);
  for (const name of ['bold', 'italic', 'strike', 'underline', 'link'])
    expect(beside(name, name === 'link' ? { href: '/a' } : {})).toHaveLength(1);
});

it('retains explicit default text across nested Callout color inheritance', () => {
  const { body } = read(
    '<figure class="callout block-color-blue"><aside class="callout block-color-red"><p>red <mark class="highlight-default">default in red</mark></p></aside><aside class="callout block-color-gray_background"><p>inherited <mark class="highlight-default">default in background</mark></p></aside></figure>'
  );
  expect(marksOf(body, 'default in red')).toEqual([]);
  expect(marksOf(body, 'default in background')).toEqual([]);
  expect(marksOf(body, 'red ')).toEqual([color('red')]);
});

it('leaves a default word uncolored inside a colored Callout', () => {
  const { body } = read(
    '<figure class="callout block-color-blue"><p>blue <mark class="highlight-default">none</mark> <mark class="highlight-red">red</mark></p></figure>'
  );
  expect(marksOf(body, 'blue ')).toEqual([color('blue')]);
  expect(marksOf(body, 'none')).toEqual([]);
  expect(marksOf(body, 'red')).toEqual([color('red')]);
});
