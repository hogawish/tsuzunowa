import type { JSONContent } from '@tiptap/core';
import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import type { PageExportSnapshot } from '@colanode/core';
import { renderNotionExportDocument } from '@colanode/ui/lib/notion-export-document';
import { previewNotionZip } from '@colanode/ui/lib/notion-import';

import { transferToNotion } from '../../../server/src/lib/notion-transfer';

const read = (body: string) =>
  previewNotionZip(
    zipSync({
      'Sample.html': strToU8(
        '<article><header><h1 class="page-title">Sample</h1></header>' +
          `<div class="page-body">${body}</div></article>`
      ),
    })
  ).items[0]!.body;
const text = (node: JSONContent): string =>
  node.text ?? (node.content ?? []).map(text).join('|');
const outline = (blocks: JSONContent[]) =>
  blocks.map((node) => [node.type, text(node), node.attrs?.indent ?? 0]);

// Notion opens the wrapper inside the paragraph, newer exports put every block
// in a `display:contents` element of its own.
const wrap = (html: string) =>
  `<div style="display:contents" dir="auto">${html}</div>`;

it.each([
  ['inside the paragraph', (html: string) => html],
  ['with a wrapper around every block', wrap],
])('keeps the levels Notion wrote %s', (_, block) => {
  const body = read(
    block(
      '<p id="1" class="">Parent<div class="indented">' +
        block(
          '<p id="2" class="">Child<div class="indented">' +
            block('<p id="3" class="">Grandchild</p>') +
            '</div></p>'
        ) +
        block('<ul id="4" class="bulleted_list"><li>Item</li></ul>') +
        block('<h3 id="5" class="">Heading</h3>') +
        '</div></p>'
    ) + block('<p id="6" class="">Next</p>')
  );
  expect(outline(body)).toEqual([
    ['paragraph', 'Parent', 0],
    ['paragraph', 'Child', 1],
    ['paragraph', 'Grandchild', 2],
    ['bulletList', 'Item', 1],
    ['heading3', 'Heading', 1],
    ['paragraph', 'Next', 0],
  ]);
});

it('reads a wrapper written after the paragraph the same way', () => {
  expect(
    outline(
      read('<p>Parent</p><div class="indented"><p>Child</p></div><p>Next</p>')
    )
  ).toEqual([
    ['paragraph', 'Parent', 0],
    ['paragraph', 'Child', 1],
    ['paragraph', 'Next', 0],
  ]);
});

it('keeps blank paragraphs the writer left, including after nested ones', () => {
  expect(
    outline(
      read(
        '<p id="1" class="">Parent<div class="indented"><p id="2" class="">Child</p></div></p>' +
          '<p id="3" class=""></p><p id="4" class="">Next</p>'
      )
    )
  ).toEqual([
    ['paragraph', 'Parent', 0],
    ['paragraph', 'Child', 1],
    ['paragraph', '', 0],
    ['paragraph', 'Next', 0],
  ]);
});

it('does not indent what toggles and to-dos hold in the same wrapper', () => {
  const [toggle, list] = read(
    '<details open=""><summary>Toggle</summary><div class="indented">' +
      '<p id="1" class="">Inside<div class="indented"><p id="2" class="">Deeper</p></div></p>' +
      '</div></details>' +
      '<ul class="to-do-list"><li><div class="checkbox checkbox-on"></div> ' +
      '<span class="to-do-children-checked">Task</span>' +
      '<div class="indented"><p id="3" class="">Note</p></div></li></ul>'
  );
  expect(outline(toggle!.content!)).toEqual([
    ['paragraph', 'Toggle', 0],
    ['paragraph', 'Inside', 0],
    ['paragraph', 'Deeper', 1],
  ]);
  const levels: unknown[] = [];
  const walk = (node: JSONContent) => {
    levels.push(node.attrs?.indent);
    node.content?.forEach(walk);
  };
  walk(list!);
  expect(levels.every((level) => level === undefined)).toBe(true);
  expect(text(list!)).toContain('Note');
});

const snapshot = (blocks: JSONContent[]): PageExportSnapshot => ({
  id: 'page',
  name: 'Page',
  kind: 'page',
  children: [],
  files: [],
  nextOffset: null,
  content: {
    type: 'rich_text',
    blocks: mapContentsToBlocks('page', blocks, new Map()),
  },
});
const nested: JSONContent[] = [
  ['paragraph', 'One', 0],
  ['paragraph', 'Two', 1],
  ['paragraph', 'Three', 2],
  ['heading1', 'Four', 1],
  ['paragraph', 'Five', 0],
].map(([type, text, indent]) => ({
  type: type as string,
  attrs: { id: String(text), indent },
  content: [{ type: 'text', text: String(text) }],
}));

it('exports the levels in a form that imports back', () => {
  const page = snapshot(nested);
  const html = renderNotionExportDocument(
    page,
    new Map([['page', page]]),
    (id) => 'https://example.com/' + id
  );
  expect(outline(read(html.innerHTML))).toEqual(
    outline(buildEditorContent('page', page.content).content!)
  );
});

it('sends nested blocks to Notion as children of their paragraph', async () => {
  const page = snapshot(nested);
  const added: [string, string][] = [];
  const names = new Map<string, string>();
  let next = 0;
  await transferToNotion({
    token: 'test-token',
    parent: 'a'.repeat(32),
    rootId: 'page',
    read: async () => page,
    image: async () => new Blob(),
    sleep: async () => {},
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const id = 'new-' + ++next;
      const child = body.children?.[0];
      if (child) {
        const name = child[child.type].rich_text[0].text.content;
        const parent = /blocks\/([^/]+)\/children/.exec(String(url))![1]!;
        names.set(id, name);
        added.push([name, names.get(parent) ?? 'page']);
      }
      return Response.json({ id, results: [{ id }] });
    },
  });
  expect(added).toEqual([
    ['One', 'page'],
    ['Two', 'One'],
    ['Three', 'Two'],
    ['Four', 'One'],
    ['Five', 'page'],
  ]);
});
