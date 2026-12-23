import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { expect, it, vi } from 'vitest';

import { AppAppearanceContainer } from '@colanode/ui/components/app/app-appearance-container';

const state = vi.hoisted(() => ({
  value: undefined as string | undefined,
  font: undefined as string | undefined,
  listeners: new Set<() => void>(),
  execute: vi.fn(),
  setFont: vi.fn(),
  release: undefined as (() => void) | undefined,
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

it('persists both choices with the same update operation and prevents a concurrent setting change before the first save completes', async () => {
  state.value = undefined;
  state.execute.mockImplementation(async (input: { value: string }) => {
    await new Promise<void>((resolve) => {
      state.release = resolve;
    });
    state.value =
      input.value === undefined ? undefined : JSON.parse(input.value);
    for (const listener of state.listeners) listener();
    return { success: true, output: { success: true } };
  });
  Object.assign(window, { colanode: { executeMutation: state.execute } });
  const view = render(<AppAppearanceContainer />);
  const group = screen.getByRole('group', { name: 'Theme' });
  const classic = within(group).getByRole('button', { name: /^Classic/ });
  const inherit = within(group).getByRole('button', {
    name: /Use server default/,
  });
  const tsuzunowa = within(group).getByRole('button', { name: /Tsuzunowa/ });
  expect(inherit).toHaveAttribute('aria-pressed', 'true');
  expect(classic).toHaveAttribute('aria-pressed', 'false');

  fireEvent.click(tsuzunowa);
  expect(classic).toBeDisabled();
  expect(tsuzunowa).toBeDisabled();
  expect(group).toHaveAttribute('aria-busy', 'true');
  fireEvent.click(classic);
  expect(state.execute).toHaveBeenCalledTimes(1);
  expect(state.execute).toHaveBeenLastCalledWith({
    type: 'metadata.update',
    namespace: 'test-account',
    key: 'theme.appearance',
    value: '"tsuzunowa"',
  });
  await act(async () => state.release!());
  await waitFor(() =>
    expect(tsuzunowa).toHaveAttribute('aria-pressed', 'true')
  );

  fireEvent.click(classic);
  expect(state.execute).toHaveBeenLastCalledWith({
    type: 'metadata.update',
    namespace: 'test-account',
    key: 'theme.appearance',
    value: '"classic"',
  });
  await act(async () => state.release!());
  await waitFor(() => expect(classic).toHaveAttribute('aria-pressed', 'true'));
  fireEvent.click(inherit);
  expect(state.execute).toHaveBeenLastCalledWith({
    type: 'metadata.delete',
    namespace: 'test-account',
    key: 'theme.appearance',
  });
  await act(async () => state.release!());
  await waitFor(() => expect(inherit).toHaveAttribute('aria-pressed', 'true'));
  fireEvent.click(tsuzunowa);
  await act(async () => state.release!());
  view.unmount();
  render(<AppAppearanceContainer />);
  expect(
    within(screen.getByRole('group', { name: 'Theme' })).getByRole('button', {
      name: /Tsuzunowa/,
    })
  ).toHaveAttribute('aria-pressed', 'true');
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
