import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';

vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ canEdit: false, isLocked: true }),
}));
vi.mock('@colanode/ui/contexts/database-views', () => ({
  useDatabaseViews: () => ({
    views: Array.from({ length: 40 }, (_, index) => ({
      id: 'view-' + index,
      name: 'Imported view ' + index,
      layout: 'table',
    })),
    activeViewId: 'view-0',
    onActiveViewChange: () => {},
    inline: true,
  }),
}));

// A view keeps its tab however many there are. If the row cannot shrink and
// scroll through itself, it pushes the page wider than the window and takes
// the settings and filter controls out of reach; if a tab can shrink, its
// name is squeezed until it reads downwards, one character to a line.
it('keeps every tab name on one line and sends the overflow through the row', () => {
  const { container } = render(<ViewTabs />);

  const row = container.querySelector<HTMLElement>('.database-view-tabs')!;
  expect(row.className).toContain('min-w-0');
  expect(row.className).toContain('overflow-x-auto');

  const tab = screen.getByText('Imported view 7').closest('div')!;
  expect(tab.className).toContain('shrink-0');
  expect(tab.className).toContain('whitespace-nowrap');
});

it('keeps read-only name search outside scrolling tabs, debounces and clears immediately', () => {
  vi.useFakeTimers();
  try {
    const setKeyword = vi.fn();
    const { container } = render(
      <DatabaseViewContext.Provider
        value={
          { setKeyword } as unknown as React.ContextType<
            typeof DatabaseViewContext
          >
        }
      >
        <ViewTabs />
      </DatabaseViewContext.Provider>
    );
    const input = screen.getByRole('searchbox', {
      name: 'Search records by name',
    });
    expect(container.querySelector('.database-view-tabs')).not.toContainElement(
      input
    );
    setKeyword.mockClear();
    fireEvent.change(input, { target: { value: ' 企画 ' } });
    act(() => vi.advanceTimersByTime(249));
    expect(setKeyword).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(setKeyword).toHaveBeenCalledExactlyOnceWith('企画');
    fireEvent.click(
      screen.getByRole('button', { name: 'Clear record search' })
    );
    expect(input).toHaveFocus();
    expect(setKeyword).toHaveBeenLastCalledWith('');
    fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(500));
    expect(input).toHaveValue('');
    expect(setKeyword).not.toHaveBeenCalledWith('draft');
  } finally {
    vi.useRealTimers();
  }
});

describe('name search while a Japanese IME is converting', () => {
  const setup = () => {
    const setKeyword = vi.fn();
    render(
      <DatabaseViewContext.Provider
        value={
          { setKeyword } as unknown as React.ContextType<
            typeof DatabaseViewContext
          >
        }
      >
        <ViewTabs />
      </DatabaseViewContext.Provider>
    );
    const input = screen.getByRole('searchbox', {
      name: 'Search records by name',
    });
    input.focus();
    setKeyword.mockClear();
    return { input, setKeyword };
  };
  const type = (input: HTMLElement, value: string) =>
    fireEvent.change(input, { target: { value } });
  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('searches once the typing pauses, without Enter, and leaves the field alone', () => {
    const { input, setKeyword } = setup();
    fireEvent.compositionStart(input);
    setKeyword.mockClear();
    type(input, 'き');
    wait(200);
    type(input, 'きか');
    wait(249);
    expect(setKeyword).not.toHaveBeenCalled();
    wait(1);
    expect(setKeyword).toHaveBeenCalledExactlyOnceWith('きか');
    expect(input).toHaveValue('きか');
    expect(input).toHaveFocus();

    type(input, '企画');
    fireEvent.compositionEnd(input);
    wait(250);
    expect(setKeyword).toHaveBeenLastCalledWith('企画');
  });

  it('finds half-width names from unconverted letters, and searches what was confirmed as it is', () => {
    const { input, setKeyword } = setup();
    fireEvent.compositionStart(input);
    type(input, 'ＡＢＣ－１');
    wait(250);
    expect(setKeyword).toHaveBeenLastCalledWith('ABC-1');
    expect(input).toHaveValue('ＡＢＣ－１');

    fireEvent.compositionEnd(input);
    wait(250);
    expect(setKeyword).toHaveBeenLastCalledWith('ＡＢＣ－１');
  });

  it('preserves confirmed full-width text on both sides of a conversion', () => {
    const { input, setKeyword } = setup();
    type(input, 'Ａ旧Ｂ');
    (input as HTMLInputElement).setSelectionRange(1, 2);
    fireEvent.compositionStart(input);
    type(input, 'ＡＸＢ');
    wait(250);
    expect(setKeyword).toHaveBeenLastCalledWith('ＡXＢ');
    type(input, 'Ａ新Ｂ');
    fireEvent.compositionEnd(input);
    wait(250);
    expect(setKeyword).toHaveBeenLastCalledWith('Ａ新Ｂ');
    expect(input).toHaveValue('Ａ新Ｂ');
  });

  it('keeps the search when Escape cancels a conversion', () => {
    const { input, setKeyword } = setup();
    type(input, '企画');
    wait(250);
    fireEvent.compositionStart(input);
    type(input, '企画しょ');
    wait(250);
    expect(setKeyword).toHaveBeenLastCalledWith('企画しょ');

    // Chrome sends the key first, Safari ends the composition first.
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(input).toHaveValue('企画しょ');
    type(input, '企画');
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    wait(250);
    expect(input).toHaveValue('企画');
    expect(setKeyword).toHaveBeenLastCalledWith('企画');
    expect(setKeyword).not.toHaveBeenCalledWith('');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(setKeyword).toHaveBeenLastCalledWith('');
  });
});
