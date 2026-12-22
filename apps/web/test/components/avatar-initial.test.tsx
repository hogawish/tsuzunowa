import { render } from '@testing-library/react';
import { expect, it } from 'vitest';

import { AvatarFallback } from '@colanode/ui/components/avatars/avatar-fallback';
import { ServerAvatar } from '@colanode/ui/components/servers/server-avatar';

it.each([
  ['🧪 Production', '🧪'],
  ['👩🏽‍💻 Team', '👩🏽‍💻'],
  ['🇯🇵 Japan', '🇯🇵'],
  ['e\u0301quipe', 'E\u0301'],
  ['制作', '制'],
  ['alpha', 'A'],
  ['  alpha', 'A'],
  ['', '?'],
])(
  'renders the whole leading character of %s in both fallback avatars',
  (name, initial) => {
    const { getAllByText } = render(
      <>
        <AvatarFallback id="synthetic" name={name} />
        <ServerAvatar name={name} url={null} />
      </>
    );
    expect(getAllByText(initial, { exact: true })).toHaveLength(2);
  }
);

it('continues to render a configured server image', () => {
  const { getByAltText } = render(
    <ServerAvatar name="🧪 Test" url="https://example.invalid/logo.png" />
  );
  expect(getByAltText('🧪 Test').getAttribute('src')).toBe(
    'https://example.invalid/logo.png'
  );
});
