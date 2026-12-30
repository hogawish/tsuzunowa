import { QueryClient, useQueryClient } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { expect, it, vi } from 'vitest';

import { EventBusService } from '@colanode/client/lib/event-bus';
import { App } from '@colanode/ui/components/app/app';

const fixture = vi.hoisted(() => ({ client: null as QueryClient | null }));
vi.mock('@colanode/ui/components/app/app-provider', () => ({
  AppProvider: () => {
    fixture.client = useQueryClient();
    return null;
  },
}));

it('only delivers live results to the active App and releases its worker queries on unmount', async () => {
  const bus = new EventBusService();
  const unsubscribeQuery = vi.fn(async () => {});
  vi.stubGlobal('eventBus', bus);
  vi.stubGlobal('colanode', { unsubscribeQuery });
  const publish = () =>
    bus.publish({
      type: 'query.result.updated',
      id: 'lookup',
      result: 'value',
    });
  const setQueryData = vi.spyOn(QueryClient.prototype, 'setQueryData');
  try {
    const first = render(
      <StrictMode>
        <App type="web" />
      </StrictMode>
    );
    const initial = fixture.client!;
    first.rerender(
      <StrictMode>
        <App type="desktop" />
      </StrictMode>
    );
    expect(fixture.client).toBe(initial);
    publish();
    expect(setQueryData).toHaveBeenCalledTimes(1);
    expect(initial.getQueryData(['lookup'])).toBe('value');
    initial.removeQueries({ queryKey: ['lookup'] });
    expect(unsubscribeQuery).toHaveBeenCalledExactlyOnceWith('lookup');

    initial.setQueryData(['removed-after-unmount'], 'old');
    first.unmount();
    setQueryData.mockClear();
    initial.removeQueries();
    publish();
    expect(setQueryData).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(unsubscribeQuery).toHaveBeenCalledTimes(2));
    expect(unsubscribeQuery).toHaveBeenLastCalledWith('removed-after-unmount');

    const second = render(
      <StrictMode>
        <App type="web" />
      </StrictMode>
    );
    expect(fixture.client).not.toBe(initial);
    publish();
    expect(setQueryData).toHaveBeenCalledTimes(1);
    expect(initial.getQueryData(['lookup'])).toBeUndefined();
    expect(fixture.client!.getQueryData(['lookup'])).toBe('value');
    second.unmount();
  } finally {
    setQueryData.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('says who brought the person into a new workspace', async () => {
  const bus = new EventBusService();
  vi.stubGlobal('eventBus', bus);
  const view = render(<App type="web" />);
  try {
    const workspace = (name: string) => ({ userId: name, name }) as never;
    // A workspace the person created themselves needs no notice.
    bus.publish({ type: 'workspace.created', workspace: workspace('Own') });
    bus.publish({
      type: 'workspace.created',
      workspace: workspace('Studio'),
      invitedBy: 'Olive',
    });
    expect(await screen.findByText('You joined Studio')).toBeVisible();
    expect(screen.getByText(/^Invited by Olive\./)).toBeVisible();
    expect(screen.queryByText('You joined Own')).toBeNull();
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});
