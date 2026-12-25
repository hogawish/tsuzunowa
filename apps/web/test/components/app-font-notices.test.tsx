import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { InfoContainer } from '@colanode/ui/components/app/info-container';
import { AppContext } from '@colanode/ui/contexts/app';

vi.mock('@colanode/ui/contexts/server', () => ({
  useHasServer: () => true,
  useServer: () => ({
    name: 'Example',
    domain: 'example.invalid',
    attributes: {},
    createdAt: new Date(),
  }),
}));
vi.mock('@colanode/ui/components/servers/server-avatar', () => ({
  ServerAvatar: () => null,
}));
vi.mock('@colanode/ui/components/app/info-breadcrumb', () => ({
  InfoBreadcrumb: () => null,
}));
vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: ({ children }: { children: React.ReactNode }) => (
    <main>{children}</main>
  ),
}));

it('opens the bundled font licenses as plain text without fetching them', () => {
  render(<InfoContainer />);
  const summary = screen.getByText('Third-party notices');
  const details = summary.closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  const text = details.querySelector('pre')!;
  expect(text.childElementCount).toBe(0);
  expect(text).toHaveTextContent('Noto Serif JP');
  expect(text).toHaveTextContent('The Fraunces Project Authors');
  expect(text).toHaveTextContent('SIL OPEN FONT LICENSE');
});

it('links the generated library licenses only where the web build serves them', () => {
  const link = () =>
    screen.queryByRole('link', { name: 'Licenses of the bundled libraries' });
  const view = (type: 'web' | 'desktop') => (
    <AppContext.Provider value={{ type }}>
      <InfoContainer />
    </AppContext.Provider>
  );
  const { rerender } = render(view('web'));
  fireEvent.click(screen.getByText('Third-party notices'));
  expect(link()).toHaveAttribute('href', '/third-party-licenses.txt');
  rerender(view('desktop'));
  expect(link()).toBeNull();
});
