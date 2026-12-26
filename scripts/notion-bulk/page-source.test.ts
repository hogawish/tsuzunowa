import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';

import {
  notionTemplate,
  parseNotionDocument,
  scanNotionAttachments,
} from '../../packages/ui/src/lib/notion-import-html';

const path = 'Row ' + 'a'.repeat(32) + '.html';
const html =
  '<header><img class="page-cover-image" src="cover.png"><h1 class="page-title">Row</h1>' +
  '<table class="properties"><tbody><tr class="property-row property-row-relation"><th>Related</th>' +
  '<td><a href="Other%20' +
  'b'.repeat(32) +
  '.html"><span class="icon">📄</span>Other</a></td></tr></tbody></table></header>' +
  '<div class="page-body"><nav class="table_of_contents"></nav><p>Text</p>' +
  '<figure class="file"><div class="source"><a href="Row/notes.pdf">notes.pdf</a></div></figure></div>';

test('a page read once gives what reading it twice does', () => {
  const dom = new JSDOM('');
  const { document } = dom.window;
  const readable = ({
    fragment,
    propertyTable,
    properties,
    ...rest
  }: ReturnType<typeof parseNotionDocument>) => ({
    ...rest,
    properties: [...properties].map(([name, property]) => [
      name,
      {
        ...property,
        relations: property?.relations?.map(({ target, link }) => [
          target,
          link?.outerHTML,
        ]),
      },
    ]),
    table: propertyTable?.outerHTML,
    body: Array.from(fragment.children, ({ outerHTML }: Element) => outerHTML),
  });
  try {
    const source = notionTemplate(document, path, html);
    const attachments = scanNotionAttachments(document, path, source);
    assert.ok(attachments.includes('Row/notes.pdf'));
    assert.deepEqual(attachments, scanNotionAttachments(document, path, html));
    assert.deepEqual(
      readable(parseNotionDocument(document, path, source)),
      readable(parseNotionDocument(document, path, html))
    );
  } finally {
    dom.window.close();
  }
});

test('the link of a related row does not hold on to its page', () => {
  const dom = new JSDOM('');
  try {
    const { properties } = parseNotionDocument(dom.window.document, path, html);
    const [relation] = properties.get('Related')!.relations!;
    assert.equal(relation!.target, 'Other');
    assert.equal(relation!.link!.textContent, '📄Other');
    assert.equal(relation!.link!.parentNode, null);
  } finally {
    dom.window.close();
  }
});
