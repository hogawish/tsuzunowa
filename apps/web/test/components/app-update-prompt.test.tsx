import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  callbacks: [] as { onNeedReload: () => void }[],
  needRefresh: false,
  setNeedRefresh: vi.fn(),
  updateServiceWorker: vi.fn(),
}));

vi.mock('virtual:pwa-register/react', () => ({
  useRegisterSW: (options: { onNeedReload: () => void }) => {
    state.callbacks.push(options);
    return {
      needRefresh: [state.needRefresh, state.setNeedRefresh],
      offlineReady: [false, vi.fn()],
      updateServiceWorker: state.updateServiceWorker,
    };
  },
}));
vi.mock('../../../../packages/ui/src/styles/globals.css', () => ({}));
vi.mock('@colanode/ui', () => ({ App: () => <p>Workspace</p> }));

beforeEach(() => {
  state.callbacks.length = 0;
  state.needRefresh = false;
  state.setNeedRefresh.mockReset();
  state.updateServiceWorker.mockReset();
});

it('keeps the open page while a new version waits', async () => {
  state.needRefresh = true;
  const { Root } = await import('@colanode/web/root');
  render(<Root />);
  expect(screen.getByText('Workspace')).toBeInTheDocument();
  expect(state.updateServiceWorker).not.toHaveBeenCalled();
});

it('takes the new version only once the reader asks for it', async () => {
  state.needRefresh = true;
  const { Root } = await import('@colanode/web/root');
  render(<Root />);
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(state.updateServiceWorker).toHaveBeenCalledTimes(1);
});

it('says nothing while the running version is the newest', async () => {
  const { Root } = await import('@colanode/web/root');
  render(<Root />);
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
});

it('keeps a deferred tab available without forwarding another tab’s approval', async () => {
  state.needRefresh = true;
  const { Root } = await import('@colanode/web/root');
  const first = render(<Root />);
  const second = render(<Root />);
  const callbackSecond = state.callbacks[1]!.onNeedReload;
  fireEvent.click(
    within(second.container).getByRole('button', { name: 'Not now' })
  );
  expect(
    within(second.container).getByRole('button', { name: 'Update available' })
  ).toBeVisible();
  fireEvent.click(
    within(first.container).getByRole('button', { name: 'Reload' })
  );
  expect(state.updateServiceWorker).toHaveBeenCalledTimes(1);
  act(() => callbackSecond());
  expect(
    within(second.container).getByRole('button', { name: 'Reload' })
  ).toBeVisible();
  expect(within(second.container).getByText('Workspace')).toBeVisible();
  expect(state.updateServiceWorker).toHaveBeenCalledTimes(1);
});
