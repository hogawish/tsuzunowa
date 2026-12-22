import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ServerAppearanceSettings } from '@colanode/ui/components/accounts/server-appearance-settings';

const server = vi.hoisted(() => ({
  attributes: { appearance: { theme: 'classic', version: 0 } },
}));
vi.mock('@colanode/ui/contexts/server', () => ({ useServer: () => server }));

it('requires a fresh operator choice after an external revision and sends the current account only', async () => {
  const executeMutation = vi
    .fn()
    .mockResolvedValue({
      success: true,
      output: { theme: 'tsuzunowa', version: 2 },
    });
  Object.assign(window, { colanode: { executeMutation } });
  const settings = () => <ServerAppearanceSettings accountId="operator" />;
  const view = render(settings());
  const select = screen.getByRole('combobox', { name: /Default theme/ });
  const save = screen.getByRole('button', { name: 'Save default theme' });
  fireEvent.change(select, { target: { value: 'tsuzunowa' } });
  server.attributes.appearance = { theme: 'classic', version: 1 };
  view.rerender(settings());
  expect(save).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('changed');
  fireEvent.change(select, { target: { value: 'tsuzunowa' } });
  fireEvent.click(save);
  expect(await screen.findByRole('status')).toHaveTextContent('saved');
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'server.appearance.change',
    accountId: 'operator',
    theme: 'tsuzunowa',
    expectedVersion: 1,
  });
});
