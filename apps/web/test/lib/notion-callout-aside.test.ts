import type { JSONContent } from '@tiptap/core';
import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import { previewNotionZip } from '@colanode/ui/lib/notion-import';

// The form of current Notion HTML exports: the emoji is an attribute of an
// empty span, and the body is the last of one or two boxes.
const PAGE = 'Page ' + '1'.repeat(32) + '.html';
const aside = (body: string, color = '', icon = '') =>
  '<aside class="' +
  (color && 'block-color-' + color + ' ') +
  'callout" data-notion-callout="" style="white-space:pre-wrap;display:flex" id="x">' +
  (icon && '<div style="font-size:1.5em">' + icon + '</div>') +
  '<div style="width:100%">' +
  body +
  '</div></aside>';
const emoji = (value: string) =>
  '<span class="icon" data-emoji="' + value + '"></span>';
const read = (content: string, extra: Record<string, Uint8Array> = {}) =>
  previewNotionZip(zipSync({ [PAGE]: strToU8(content), ...extra }));
const pageBody = (plan: ReturnType<typeof read>) =>
  plan.items.find((item) => item.path === PAGE)!.body;
const containers = (blocks: JSONContent[]): JSONContent[] =>
  blocks.flatMap((block) => [
    ...(block.type === 'blockquote' && block.attrs?.container === true
      ? [block]
      : []),
    ...containers(block.content ?? []),
  ]);

it('converts exported asides to Containers with their emoji, color and child order', () => {
  const plan = read(
    '<div class="page-body"><p>Before</p>' +
      aside(
        '<strong>Lead</strong> text<br/>Second line<ul class="bulleted-list"><li>Item</li></ul><p>Parent</p><div class="indented"><p>Nested</p></div><figure class="image"><img src="photo.png"/></figure>' +
          aside('Inner', 'blue_background', emoji('✨')),
        'gray_background',
        emoji('💡')
      ) +
      '<p>After</p></div>',
    { 'photo.png': new Uint8Array([137, 80, 78, 71]) }
  );
  const body = pageBody(plan);
  expect(body.map((block) => block.type)).toEqual([
    'paragraph',
    'blockquote',
    'paragraph',
  ]);
  const [outer, inner] = containers(body);
  expect(outer!.attrs).toEqual({
    container: true,
    icon: '💡',
    blockBackground: 'gray',
  });
  expect(outer!.content?.map((block) => block.type)).toEqual([
    'paragraph',
    'bulletList',
    'paragraph',
    'paragraph',
    'file',
    'blockquote',
  ]);
  expect(outer!.content![0]!.content).toEqual([
    { type: 'text', text: 'Lead', marks: [{ type: 'bold' }] },
    { type: 'text', text: ' text' },
    { type: 'hardBreak' },
    { type: 'text', text: 'Second line' },
  ]);
  expect(outer!.content![3]!.attrs?.indent).toBe(1);
  expect(inner!.attrs).toMatchObject({ icon: '✨', blockBackground: 'blue' });
  expect(plan.attachments.map((file) => file.path)).toEqual(['photo.png']);
  expect(plan.calloutDifferences ?? []).toEqual([]);
});

it('reads the color names of exported asides', () => {
  const plan = read(
    aside('<p>None</p>') +
      aside('<p>Default</p>', 'default') +
      aside('<p>Default background</p>', 'default_background') +
      aside('<p>Green background</p>', 'teal_background') +
      aside('<p>Green text</p>', 'teal') +
      aside('<p>Brown text</p>', 'brown')
  );
  const kept = containers(pageBody(plan));
  expect(kept.map((block) => block.attrs?.blockBackground)).toEqual([
    null,
    null,
    null,
    'green',
    null,
    null,
  ]);
  expect(kept[4]!.content![0]!.content![0]!.marks).toEqual([
    { type: 'color', attrs: { color: 'green' } },
  ]);
  expect(kept[5]!.content![0]!.content![0]!.marks).toEqual([
    { type: 'color', attrs: { color: 'brown' } },
  ]);
  expect(plan.calloutDifferences ?? []).toEqual([]);
});

it('omits and reports icons that are not an emoji', () => {
  const plan = read(
    aside(
      '<p>Built-in</p>',
      '',
      '<img class="icon notion-static-icon" src="https://example.invalid/icons/bell_gray.svg">'
    ) +
      aside('<p>Own</p>', '', '<img class="icon" src="icon.png">') +
      aside('<p>Unknown</p>', '', emoji('not an emoji')),
    { 'icon.png': new Uint8Array([1, 2, 3]) }
  );
  const kept = containers(pageBody(plan));
  expect(kept.map((block) => block.attrs?.icon)).toEqual([null, null, null]);
  expect(
    kept.map((block) => block.content!.map(({ content }) => content![0]!.text))
  ).toEqual([['Built-in'], ['Own'], ['Unknown']]);
  expect(plan.calloutDifferences?.map(({ code }) => code)).toEqual([
    'callout-icon',
    'callout-icon',
    'callout-icon',
  ]);
});

it('keeps a database in its place inside an exported aside', () => {
  const stem = PAGE.replace('.html', '');
  const db = stem + '/Tasks ' + 'b'.repeat(32) + '.csv';
  const plan = read(
    aside('<p>Before</p><a href="' + db + '">Tasks</a><p>After</p>'),
    { [db]: strToU8('Name\nRow') }
  );
  const [outer] = containers(pageBody(plan));
  expect(outer!.content?.map((block) => block.type)).toEqual([
    'paragraph',
    'database',
    'paragraph',
  ]);
});

it('gives a list item its own line before a leading Container', () => {
  const plan = read(
    '<ul><li>' + aside('<p>Inside</p>') + '</li><li>Text</li></ul>'
  );
  const [first, second] = pageBody(plan)[0]!.content!;
  expect(first!.content!.map((block) => block.type)).toEqual([
    'paragraph',
    'blockquote',
  ]);
  expect(second!.content!.map((block) => block.type)).toEqual(['paragraph']);
});
