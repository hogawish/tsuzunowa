import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const syncing = vi.hoisted(() => ({ value: false }));
vi.mock('@colanode/ui/hooks/use-roots-syncing', () => ({
  useRootsSyncing: () => syncing.value,
}));

import { NodeErrorContainer } from '@colanode/ui/components/nodes/node-error-container';

it('says the node has not arrived while a space is still being read', () => {
  syncing.value = true;
  render(<NodeErrorContainer />);
  expect(
    screen.getByText('This content has not arrived on this device yet.')
  ).toBeTruthy();
  // Nothing is said about deletion or access: neither has been established.
  expect(screen.queryByText(/deleted/)).toBeNull();
});

it('offers another look instead of asking for a reload', () => {
  syncing.value = true;
  const reset = vi.fn();
  render(<NodeErrorContainer reset={reset} />);
  screen.getByRole('button', { name: 'Try again' }).click();
  expect(reset).toHaveBeenCalled();
});

it('takes the look again on its own once every space has been read', () => {
  syncing.value = true;
  const reset = vi.fn();
  const { rerender } = render(<NodeErrorContainer reset={reset} />);
  expect(reset).not.toHaveBeenCalled();
  syncing.value = false;
  rerender(<NodeErrorContainer reset={reset} />);
  expect(reset).toHaveBeenCalledTimes(1);
});

it('reports a missing node once the spaces have been read', () => {
  syncing.value = false;
  render(<NodeErrorContainer />);
  expect(screen.getByText(/does not exist/)).toBeTruthy();
});
