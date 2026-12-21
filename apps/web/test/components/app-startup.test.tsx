import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AppProvider } from '@colanode/ui/components/app/app-provider';

const state = vi.hoisted(() => ({ init: vi.fn(), preload: vi.fn() }));
vi.mock('@colanode/core', () => ({ build: { version: 'test', sha: 'test' } }));
vi.mock('@colanode/ui/collections', () => ({
  collections: { preload: state.preload },
}));
vi.mock('@colanode/ui/components/app/app-assets', () => ({
  AppAssets: () => null,
}));
vi.mock('@colanode/ui/components/app/app-layout', () => ({
  AppLayout: () => <p>Ready workspace</p>,
}));
vi.mock('@colanode/ui/components/app/app-loading', () => ({
  AppLoading: () => <p role="status">Opening workspace</p>,
}));
vi.mock('@colanode/ui/components/app/app-reset', () => ({
  AppReset: () => <p>Reset confirmation</p>,
}));
vi.mock('@colanode/ui/components/app/app-theme-provider', () => ({
  AppThemeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/app/radar-provider', () => ({
  RadarProvider: ({ children }: { children: ReactNode }) => children,
}));

beforeEach(() => {
  state.init.mockReset().mockResolvedValue('success');
  state.preload.mockReset().mockResolvedValue(undefined);
  Object.assign(window, { colanode: { init: state.init } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

it('shows recovery when initialization returns an error instead of an empty page', async () => {
  state.init.mockResolvedValue('error');
  render(<AppProvider type="web" />);
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not open Tsuzunowa'
  );
  expect(screen.getByRole('button', { name: 'Reload page' })).toBeVisible();
});

it('shows recovery when collection preload rejects', async () => {
  state.preload.mockRejectedValue(new Error('Collection unavailable'));
  render(<AppProvider type="web" />);
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not open Tsuzunowa'
  );
});

it('handles a rejected worker initialization without clearing saved data', async () => {
  state.init.mockRejectedValue(new Error('Worker unavailable'));
  render(<AppProvider type="web" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('saved data');
  expect(state.preload).not.toHaveBeenCalled();
});

it('turns a stalled startup into a visible retry and can still finish later', async () => {
  vi.useFakeTimers();
  let complete!: (value: string) => void;
  state.init.mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    })
  );
  render(<AppProvider type="web" />);
  expect(screen.getByRole('status')).toHaveTextContent('Opening workspace');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20_000);
  });
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not open Tsuzunowa'
  );
  await act(async () => {
    complete('success');
  });
  expect(screen.getByText('Ready workspace')).toBeVisible();
});

it('uses a native desktop restart after an initialization error', async () => {
  state.init.mockResolvedValue('error');
  const restart = vi.fn(async () => undefined);
  Object.assign(window.colanode, { restart });
  render(<AppProvider type="desktop" />);
  const button = await screen.findByRole('button', { name: 'Restart app' });
  fireEvent.click(button);
  expect(restart).toHaveBeenCalledTimes(1);
  expect(state.init).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull();
});
it('offers a full restart instruction on mobile rather than reloading its webview', async () => {
  state.init.mockResolvedValue('error');
  render(<AppProvider type="mobile" />);
  expect(
    await screen.findByText('Quit and reopen the app to try again.')
  ).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull();
});
