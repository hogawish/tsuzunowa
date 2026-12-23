import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { AppAppearanceContainer } from '@colanode/ui/components/app/app-appearance-container';
import { whenIntroductionFontReady } from '@colanode/ui/lib/appearance-font-loader';

const state = vi.hoisted(() => ({
  value: undefined as string | undefined,
  font: undefined as string | undefined,
  listeners: new Set<() => void>(),
  execute: vi.fn(),
  setFont: vi.fn(),
  setTheme: vi.fn(),
}));

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: (_namespace: string, key: string) => {
    const value = useSyncExternalStore(
      (onChange) => {
        state.listeners.add(onChange);
        return () => state.listeners.delete(onChange);
      },
      () =>
        key === 'theme.appearance'
          ? state.value
          : key === 'theme.font'
            ? state.font
            : undefined
    );
    if (key === 'theme.font') {
      return [
        value,
        (next: string | undefined) => {
          state.setFont(next);
          state.font = next;
          for (const listener of state.listeners) listener();
        },
      ];
    }
    if (key === 'theme.appearance') {
      return [
        value,
        (next: string | undefined) => {
          state.setTheme(next);
          state.value = next;
          for (const listener of state.listeners) listener();
        },
      ];
    }
    return [value, vi.fn()];
  },
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ accountId: 'test-account' }),
}));
vi.mock('@colanode/ui/contexts/theme', () => ({
  useTheme: () => ({ mode: 'light', color: undefined }),
}));
vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: ({ children }: { children: React.ReactNode }) => (
    <main>{children}</main>
  ),
}));
vi.mock('@colanode/ui/components/app/app-appearance-breadcrumb', () => ({
  AppAppearanceBreadcrumb: () => null,
}));

afterEach(() => {
  Reflect.deleteProperty(document, 'fonts');
});

it('applies each theme choice at once, without waiting for a save', () => {
  state.value = undefined;
  // A worker that never answers. The theme must still change.
  state.execute.mockReset().mockImplementation(() => new Promise(() => {}));
  Object.assign(window, { colanode: { executeMutation: state.execute } });
  const view = render(<AppAppearanceContainer />);
  const group = screen.getByRole('group', { name: 'Theme' });
  const button = (name: RegExp) => within(group).getByRole('button', { name });
  const inherit = /Use server default/;
  expect(button(inherit)).toHaveAttribute('aria-pressed', 'true');

  for (const [name, value] of [
    [/^Tsuzunowa/, 'tsuzunowa'],
    [/^Classic/, 'classic'],
    [inherit, undefined],
    [/^Tsuzunowa/, 'tsuzunowa'],
  ] as const) {
    fireEvent.click(button(name));
    expect(state.setTheme).toHaveBeenLastCalledWith(value);
    expect(button(name)).toHaveAttribute('aria-pressed', 'true');
    expect(within(group).getAllByRole('button', { pressed: true })).toEqual([
      button(name),
    ]);
    for (const option of within(group).getAllByRole('button')) {
      expect(option).toBeEnabled();
    }
  }

  view.unmount();
  render(<AppAppearanceContainer />);
  expect(
    within(screen.getByRole('group', { name: 'Theme' })).getByRole('button', {
      pressed: true,
    })
  ).toHaveAccessibleName(/Tsuzunowa/);
});

it('fetches font files when the reader reaches for the control, and not before', () => {
  state.font = undefined;
  const load = vi.fn(() => Promise.resolve());
  Object.assign(document, { fonts: { load } });
  render(<AppAppearanceContainer />);
  const control = screen.getByRole('combobox', { name: 'Font' });
  expect(load).not.toHaveBeenCalled();

  fireEvent.pointerEnter(control);
  expect(load).toHaveBeenCalledTimes(2);
  fireEvent.focus(control);
  expect(load).toHaveBeenCalledTimes(2);
  expect(state.font).toBeUndefined();

  act(() => {
    fireEvent.change(control, { target: { value: 'introduction' } });
  });
  load.mockClear();
  fireEvent.pointerEnter(control);
  expect(load).not.toHaveBeenCalled();
});

it('keeps the font control available during a delayed change and clears its local status on cancel', async () => {
  state.font = 'introduction';
  const arrivals: Array<() => void> = [];
  Object.assign(document, {
    fonts: {
      load: () => new Promise<void>((resolve) => arrivals.push(resolve)),
    },
  });
  render(<AppAppearanceContainer />);
  const control = screen.getByRole('combobox', { name: 'Font' });
  const applied = vi.fn();
  let cancel!: () => void;
  act(() => {
    cancel = whenIntroductionFontReady(applied, 'test-account');
  });
  expect(screen.queryByText('Loading font…')).toBeNull();
  const status = await screen.findByText('Loading font…');
  expect(status.closest('[role="status"]')).toBeInTheDocument();
  expect(control).toBeEnabled();
  fireEvent.change(control, { target: { value: 'system' } });
  expect(control).toHaveValue('system');
  await act(async () => {
    cancel();
    arrivals.forEach((resolve) => resolve());
  });
  expect(screen.queryByText('Loading font…')).toBeNull();
  expect(applied).not.toHaveBeenCalled();
});

it('defaults to device sans-serif and applies a new font without waiting for a save', async () => {
  state.value = 'classic';
  state.font = undefined;
  state.setFont.mockClear();
  // A worker that never answers. The font must still change.
  state.execute.mockReset().mockImplementation(() => new Promise(() => {}));
  Object.assign(window, { colanode: { executeMutation: state.execute } });
  let view = render(<AppAppearanceContainer />);
  const control = () => screen.getByRole('combobox', { name: 'Font' });
  const serif = 'Noto Serif JP & Fraunces';
  const sans = 'Device sans-serif (default)';
  expect(control()).toHaveDisplayValue(sans);
  expect(control()).toHaveAccessibleDescription(
    /device’s default sans-serif font/
  );
  expect(control()).toHaveValue('system');
  expect(state.setFont).not.toHaveBeenCalled();
  for (const value of ['introduction', 'system']) {
    act(() => {
      fireEvent.change(control(), { target: { value } });
    });
    expect(state.setFont).toHaveBeenLastCalledWith(value);
    const label = value === 'system' ? sans : serif;
    expect(control()).toHaveDisplayValue(label);
    expect(control()).toBeEnabled();
    view.unmount();
    view = render(<AppAppearanceContainer />);
    expect(control()).toHaveValue(value);
    expect(control()).toHaveDisplayValue(label);
    expect(control()).toHaveAccessibleDescription(
      value === 'system'
        ? /device’s default sans-serif font/
        : /Noto Serif JP for body text and Japanese headings, and Fraunces for Latin headings/
    );
    expect(screen.getByRole('button', { name: /^Classic/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  }
  // The theme save is a separate operation and is untouched by the font.
  expect(state.execute).not.toHaveBeenCalled();
});
