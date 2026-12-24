import { getSchema, type JSONContent } from '@tiptap/core';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import { CodeMark } from '@colanode/ui/editor/extensions/code';
import { ColorMark } from '@colanode/ui/editor/extensions/color';
import { HighlightMark } from '@colanode/ui/editor/extensions/highlight';
import { previewNotionZip } from '@colanode/ui/lib/notion-import';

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

it('keeps the text and says so where the editor has no such color', () => {
  const { body, warnings } = read(
    '<p><mark class="highlight-brown">brown</mark><mark class="highlight-brown_background">under</mark><mark class="highlight-red"><code>code</code><mark class="highlight-brown">inner brown</mark></mark></p><p class="block-color-brown_background">block</p>'
  );
  expect(marksOf(body, 'brown')).toEqual([]);
  expect(marksOf(body, 'under')).toEqual([]);
  // The color around it would be the wrong one.
  expect(marksOf(body, 'inner brown')).toEqual([]);
  // Inline code excludes other marks in the editor.
  expect(marksOf(body, 'code')).toEqual([{ type: 'code' }]);
  expect(body[1]!.attrs?.blockBackground).toBe('brown');
  expect(warnings.filter((text) => text.includes('color'))).toHaveLength(2);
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

it('leaves a default word uncolored inside a colored Callout', () => {
  const { body } = read(
    '<figure class="callout block-color-blue"><p>blue <mark class="highlight-default">none</mark> <mark class="highlight-red">red</mark></p></figure>'
  );
  expect(marksOf(body, 'blue ')).toEqual([color('blue')]);
  expect(marksOf(body, 'none')).toEqual([]);
  expect(marksOf(body, 'red')).toEqual([color('red')]);
});
