import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import { previewNotionZip } from '@colanode/ui/lib/notion-import';

const archive = (files: Record<string, string>) =>
  zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, text]) => [path, strToU8(text)])
    )
  );
const row = (state: string, body: string) =>
  '<table class="properties"><tr class="property-row property-row-select"><th>State</th><td><span class="selected-value">' +
  state +
  '</span></td></tr><tr class="property-row property-row-text"><th>Empty</th><td></td></tr></table>' +
  '<div class="page-body"><p>' +
  body +
  '</p></div>';

it('keeps the values of a row page that no database claims', () => {
  const lost = 'Lost/Solaris ' + 'c'.repeat(32) + '.html';
  const plan = previewNotionZip(
    archive({
      'Books.csv': 'Name,State\nDune,Read',
      'Books/Dune.html': row('Read', 'Spice'),
      [lost]: row('Waiting', 'Ocean'),
    })
  );
  const find = (path: string) => plan.items.find((item) => item.path === path)!;
  expect(find('Books/Dune.html').kind).toBe('record');
  expect(JSON.stringify(find('Books/Dune.html').body)).not.toContain('Read');
  expect(find(lost).kind).toBe('page');
  const text = (value: string) => ({
    type: 'paragraph',
    content: [{ type: 'text', text: value }],
  });
  expect(find(lost).body).toEqual([
    {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [
            { type: 'tableHeader', content: [text('State')] },
            { type: 'tableCell', content: [text('Waiting')] },
          ],
        },
      ],
    },
    text('Ocean'),
  ]);
  expect(plan.warnings.join()).toContain(
    'Kept the property values of 1 database row '
  );
});
