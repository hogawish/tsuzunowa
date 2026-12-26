import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calloutAppearance,
  notionCalloutMarkdown,
  safeCalloutLink,
} from './callout.mjs';

test('Callout appearance preserves emoji and known palette without interpreting icon URLs', () => {
  const expected = { container: true, icon: '💡', blockBackground: 'blue' };
  for (const color of ['blue_background', 'blue_bg'])
    assert.deepEqual(
      calloutAppearance({ type: 'emoji', emoji: '💡' }, color).attrs,
      expected
    );
  assert.equal(calloutAppearance('👩🏽‍💻', 'red').textColor, 'red');
  for (const color of ['default', 'default_background', 'default_bg'])
    assert.deepEqual(calloutAppearance(null, color), {
      attrs: { container: true, icon: null, blockBackground: null },
      textColor: null,
      differences: [],
    });
  assert.equal(
    calloutAppearance(null, 'teal_background').attrs.blockBackground,
    'green'
  );
  assert.equal(calloutAppearance(null, 'teal').textColor, 'green');
  assert.equal(
    calloutAppearance(null, 'brown_background').attrs.blockBackground,
    'brown'
  );
  assert.equal(calloutAppearance(null, 'brown').textColor, 'brown');
  assert.deepEqual(calloutAppearance(null, 'brown').differences, []);
  for (const icon of [
    'https://example.invalid/icon.png',
    {
      type: 'external',
      external: { url: 'https://example.invalid/private?secret=synthetic' },
    },
    { type: 'custom_emoji', custom_emoji: { id: 'x' } },
    '<img src=x>',
  ]) {
    const result = calloutAppearance(icon, 'evil');
    assert.equal(result.attrs.icon, null);
    assert.deepEqual(result.differences, ['callout-icon', 'callout-color']);
    assert(!JSON.stringify(result).includes('https://'));
  }
});

test('Callout Markdown retains v1 tabs and v2 child order, nested tags and fenced literals', () => {
  for (const tab of ['', '\t']) {
    const input =
      '<callout icon="💡" color="blue_bg">\n' +
      [
        'Text',
        '',
        '<callout color="red_bg">',
        'Child',
        '</callout>',
        '```html',
        '</callout>',
        '```',
      ]
        .map((line) => tab + line)
        .join('\n') +
      '\n</callout>\nAfter';
    const token = notionCalloutMarkdown.tokenizer(input);
    assert(token);
    assert.equal(token.icon, '💡');
    assert.equal(
      token.body,
      'Text\n\n<callout color="red_bg">\nChild\n</callout>\n```html\n</callout>\n```\n'
    );
    assert.equal(input.slice(token.raw.length), 'After');
  }
  assert.equal(
    notionCalloutMarkdown.tokenizer('\\<callout>\nText\n</callout>'),
    undefined
  );
  assert.equal(
    notionCalloutMarkdown.tokenizer('<callout>\nUnclosed'),
    undefined
  );
  const duplicate = notionCalloutMarkdown.tokenizer(
    '<callout icon="💡" icon="👀" extra="x">\n</callout>'
  );
  assert.equal(duplicate.icon, undefined);
  assert.deepEqual(duplicate.differences, ['callout-attributes']);
});

test('Callout link policy preserves safe references without credentials or temporary signed URLs', () => {
  assert.equal(
    safeCalloutLink('https://example.com/target'),
    'https://example.com/target'
  );
  assert.equal(
    safeCalloutLink('mailto:test@example.invalid'),
    'mailto:test@example.invalid'
  );
  for (const value of [
    'javascript:alert(1)',
    'data:text/html,x',
    'https://user:private@example.invalid/',
    'https://example.invalid/file?X-Amz-Signature=private',
    'https://example.invalid/file?signature=private',
  ])
    assert.equal(safeCalloutLink(value), undefined);
});
