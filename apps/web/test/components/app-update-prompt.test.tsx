import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  needRefresh: false,
  setNeedRefresh: vi.fn(),
  updateServiceWorker: vi.fn(),
}));

vi.mock('virtual:pwa-register/react', () => ({
  useRegisterSW: () => ({
    needRefresh: [state.needRefresh, state.setNeedRefresh],
    offlineReady: [false, vi.fn()],
    updateServiceWorker: state.updateServiceWorker,
  }),
}));
vi.mock('../../../../packages/ui/src/styles/globals.css', () => ({}));
vi.mock('@colanode/ui', () => ({ App: () => <p>Workspace</p> }));

beforeEach(() => {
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
