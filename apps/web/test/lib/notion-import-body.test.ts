import { getSchema, type JSONContent } from '@tiptap/core';
import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import { richTextContentSchema } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import {
  BlockquoteNode,
  BoldMark,
  BulletListNode,
  CodeBlockNode,
  CodeMark,
  DocumentNode,
  Heading1Node,
  IdExtension,
  ListItemNode,
  OrderedListNode,
  ParagraphNode,
  StrikethroughMark,
  TaskItemNode,
  TaskListNode,
  TextNode,
  ToggleNode,
} from '@colanode/ui/editor/extensions';
import { previewNotionZip } from '@colanode/ui/lib/notion-import';

// The class names and attributes of current Notion exports, around invented
// text.
const PAGE = 'Page ' + '1'.repeat(32);
const read = (body: string, extension = 'html') => {
  const plan = previewNotionZip(
    zipSync({ [PAGE + '.' + extension]: strToU8(body) })
  );
  return { ...plan, body: plan.items[0]!.body };
};
const text = (node: JSONContent): string =>
  node.text ?? (node.content ?? []).map(text).join('');
/** The first line of each item, its state, and what it holds. */
const items = (list: JSONContent): unknown[] =>
  list.content!.map((item) => [
    text(item.content![0]!),
    ...(item.type === 'taskItem' ? [item.attrs!.checked] : []),
    ...item
      .content!.slice(1)
      .map((child) =>
        /List$/.test(child.type!) ? items(child) : [child.type, text(child)]
      ),
  ]);

const schema = getSchema([
  BoldMark,
  StrikethroughMark,
  BlockquoteNode,
  DocumentNode,
  TextNode,
  ParagraphNode,
  Heading1Node,
  BulletListNode,
  OrderedListNode,
  ListItemNode,
  TaskListNode,
  TaskItemNode,
  ToggleNode,
  CodeBlockNode,
  CodeMark,
  IdExtension,
]);
/** What a page still holds after it was saved, synced and opened again. */
const reopened = (body: JSONContent[]) => {
  const document = new YDoc();
  document.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: mapContentsToBlocks('page', body, new Map()),
  });
  const remote = new YDoc(encodeState(document.getState()));
  const content = buildEditorContent('page', remote.getObject());
  schema.nodeFromJSON(content).check();
  return content.content!;
};

const todo = (state: 'on' | 'off', line: string, children = '') =>
  '<ul id="x" class="to-do-list" dir="auto"><li><input type="checkbox" class="checkbox checkbox-' +
  state +
  '" disabled=""' +
  (state === 'on' ? ' checked=""' : '') +
  '/><span class="to-do-children-' +
  (state === 'on' ? 'checked' : 'unchecked') +
  '">' +
  line +
  '</span>' +
  (children && '<div class="indented">' + children + '</div>') +
  '</li></ul>';
const numbered = (start: number, line: string, type = '1') =>
  `<ol type="${type}" id="x" class="numbered-list" start="${start}" dir="auto"><li>${line}</li></ol>`;

it('combines task backgrounds and nested code language/background through the actual schema and CRDT', () => {
  const { body } = read(
    '<ul class="block-color-teal_background"><li><input type="checkbox" checked/><span>Task</span><div><pre class="block-color-yellow_background"><code class="language-python">print(1)</code></pre></div></li></ul>'
  );
  expect(body[0]?.type).toBe('taskList');
  const loaded = reopened(body);
  const node = schema.nodeFromJSON({ type: 'doc', content: loaded });
  node.check();
  const item = node.toJSON().content![0]!.content![0]!;
  expect(item.attrs).toMatchObject({ checked: true, blockBackground: 'green' });
  expect(item.content![0]!.type).toBe('paragraph');
  const code = item.content!.find((child) => child.type === 'codeBlock')!;
  expect(code.attrs).toMatchObject({
    language: 'python',
    blockBackground: 'yellow',
  });
  expect(text(code)).toBe('print(1)');
});

it('keeps whether each to-do is done, with its text and children', () => {
  const { body, warnings } = read(
    todo('on', '<strong>Done</strong> <del>text</del>') +
      todo(
        'off',
        'Open',
        todo('on', 'Child', '<p>Note</p>') +
          '<ul class="bulleted-list"><li>Bullet</li></ul>'
      ) +
      todo('off', '')
  );
  expect(body.map((block) => block.type)).toEqual(['taskList']);
  const expected = [
    ['Done text', true],
    ['Open', false, [['Child', true, ['paragraph', 'Note']]], [['Bullet']]],
    ['', false],
  ];
  expect(items(body[0]!)).toEqual(expected);
  expect(items(reopened(body)[0]!)).toEqual(expected);
  expect(body[0]!.content![0]!.content![0]!.content![0]!.marks).toEqual([
    { type: 'bold' },
  ]);
  expect(warnings.filter((warning) => /checkbox/i.test(warning))).toEqual([]);
});

it('reads to-dos of older exports and of Markdown', () => {
  const older = read(
    '<ul class="to-do-list"><li><div class="checkbox checkbox-on"></div> <span class="to-do-children-checked">Done</span></li></ul>' +
      '<ul class="to-do-list"><li><div class="checkbox checkbox-off"></div> <span class="to-do-children-unchecked">Open</span></li></ul>'
  );
  const markdown = read('- [x] Done\n- [ ] Open\n', 'md');
  const loose = read('- [x] Done\n\n- [ ] Open\n', 'md');
  for (const { body } of [older, markdown, loose]) {
    expect(body.map((block) => block.type)).toEqual(['taskList']);
    expect(items(body[0]!)).toEqual([
      ['Done', true],
      ['Open', false],
    ]);
  }
  const mixed = read('- Bullet\n- [x] Done\n- Last\n', 'md').body;
  expect(mixed.map((block) => block.type)).toEqual([
    'bulletList',
    'taskList',
    'bulletList',
  ]);
});

it('joins numbered items exported one list each, and keeps later numbers', () => {
  const { body } = read(
    numbered(1, 'One') +
      '<div style="display:contents">' +
      numbered(2, 'Two') +
      '</div>' +
      numbered(3, 'Three' + numbered(1, 'a', 'a') + numbered(2, 'b', 'a')) +
      '<p>Between</p>' +
      numbered(4, 'Four') +
      numbered(5, 'Five') +
      numbered(1, 'Again')
  );
  const shape = (blocks: JSONContent[]) =>
    blocks.map((block) => [
      block.type,
      block.attrs?.start ?? 1,
      block.content!.length,
    ]);
  const expected = [
    ['orderedList', 1, 3],
    ['paragraph', 1, 1],
    ['orderedList', 4, 2],
    ['orderedList', 1, 1],
  ];
  expect(shape(body)).toEqual(expected);
  expect(shape(reopened(body))).toEqual(expected);
  const inner = body[0]!.content![2]!.content![1]!;
  expect(inner.attrs).toEqual({ type: 'a', preserveStart: true });
  expect(items(inner)).toEqual([['a'], ['b']]);
});

it('does not join lists at different levels', () => {
  const { body } = read(
    '<p>Parent<div class="indented">' +
      numbered(1, 'Inner') +
      '</div></p>' +
      numbered(2, 'Outer')
  );
  expect(body.map((block) => [block.attrs?.indent ?? 0, text(block)])).toEqual([
    [0, 'Parent'],
    [1, 'Inner'],
    [0, 'Outer'],
  ]);
});

it('gives an item its own line before anything that is not text', () => {
  const { body } = read(
    '<ul><li><ul><li>List</li></ul></li><li><pre><code>code</code></pre></li><li><h1>Heading</h1></li><li></li><li>Text</li></ul>' +
      todo('off', '', '<details open=""><summary>Toggle</summary></details>')
  );
  expect(() => reopened(body)).not.toThrow();
  expect(
    body[0]!.content!.map((item) => item.content!.map((child) => child.type))
  ).toEqual([
    ['paragraph', 'bulletList'],
    ['paragraph', 'codeBlock'],
    ['paragraph', 'heading1'],
    ['paragraph'],
    ['paragraph'],
  ]);
  expect(body[1]!.content![0]!.content!.map((child) => child.type)).toEqual([
    'paragraph',
    'toggle',
  ]);
});

it('gives an empty quote a line', () => {
  const { body } = read('<blockquote></blockquote>');
  expect(() => reopened(body)).not.toThrow();
});

it('keeps the source of equations instead of their drawn characters', () => {
  const drawn =
    '<span class="katex"><span class="katex-html" aria-hidden="true"><span class="mord">N</span><span class="mord">1</span></span></span>';
  const { body, warnings } = read(
    '<p>A <strong>share <span data-notion-inline-equation="\\frac{1}{N}" class="notion-text-equation-token" contenteditable="false">' +
      drawn +
      '</span></strong> each</p>' +
      '<figure class="equation" data-notion-equation="a &amp;= b \\\\\nc &amp;= d"><style>x</style><div class="equation-container">' +
      drawn +
      '</div></figure>' +
      '<figure class="equation"><div class="equation-container"><span class="katex"><span class="katex-mathml"><math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span></span></div></figure>'
  );
  expect(body[0]!.content).toEqual([
    { type: 'text', text: 'A ' },
    { type: 'text', text: 'share ', marks: [{ type: 'bold' }] },
    { type: 'text', text: '\\frac{1}{N}', marks: [{ type: 'code' }] },
    { type: 'text', text: ' each' },
  ]);
  expect(body.slice(1)).toEqual([
    {
      type: 'codeBlock',
      attrs: { language: 'latex' },
      content: [{ type: 'text', text: 'a &= b \\\\\nc &= d' }],
    },
    {
      type: 'codeBlock',
      attrs: { language: 'latex' },
      content: [{ type: 'text', text: 'x^2' }],
    },
  ]);
  expect(warnings.filter((text) => text.includes('LaTeX'))).toHaveLength(1);
  expect(() => reopened(body)).not.toThrow();
});

it('keeps the language of code under the name the editor knows', () => {
  const code = (language: string) =>
    `<pre class="code"><code class="language-${language}">x</code></pre>`;
  const { body } = read(
    ['python', 'jsx', 'HTML', 'plain', 'abap'].map(code).join('') +
      '<pre><code>x</code></pre>'
  );
  expect(body.map((block) => block.attrs?.language)).toEqual([
    'python',
    'javascript',
    'xml',
    undefined,
    'abap',
    undefined,
  ]);
});

it('says when a table of contents was left out', () => {
  const { body, warnings } = read(
    '<nav class="block-color-gray table_of_contents"><a href="#x">Heading</a></nav><p>Text</p>'
  );
  expect(body.map(text)).toEqual(['Text']);
  expect(
    warnings.filter((warning) => warning.includes('table of contents'))
  ).toHaveLength(1);
});
