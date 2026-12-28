import { expect, it } from 'vitest';

import type { FieldAttributes, FieldValue } from '@colanode/core';
import { renderValue } from '@colanode/server/lib/static-site/render-database';

const field: FieldAttributes = {
  id: 'amount',
  type: 'number',
  name: 'Price',
  index: 'a0',
  previous: [{ id: 'price', type: 'text' }],
};
const render = (fields: Record<string, FieldValue>) =>
  renderValue(field, { id: 'row', name: 'Row', fields } as never, {
    link: () => null,
    person: () => '',
  });

it('shows what the column could not convert, as text only', () => {
  const html = render({ price: { type: 'text', value: '<b>5</b>' } });
  expect(html).toEqual({
    html: '<span class="original" title="Not converted when the type of this column was changed">&lt;b&gt;5&lt;/b&gt;</span>',
  });
  expect(
    render({
      price: { type: 'text', value: '1,234' },
      amount: { type: 'number', value: 1234 },
    }).html
  ).not.toContain('1,234');
});
