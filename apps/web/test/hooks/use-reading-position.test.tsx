import { act, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useReadingPosition } from '@colanode/ui/hooks/use-reading-position';

const state = vi.hoisted(() => ({
  pathname: '/workspace/viewer/pagepg',
  hash: '',
  saved: undefined as { scrollX: number; scrollY: number } | undefined,
  askedFor: '',
}));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({
    latestLocation: { pathname: state.pathname, hash: state.hash },
  }),
  useElementScrollRestoration: ({ id }: { id: string }) => {
    state.askedFor = id;
    return state.saved;
  },
}));

// The browser never scrolls past the end of what is there.
let height = 0;
const grow = (next: number) => {
  height = next;
  vi.advanceTimersByTime(50);
};
const View = ({ enabled }: { enabled?: boolean }) => {
  const ref = useRef<HTMLDivElement>(null!);
  const { scrollId, returning } = useReadingPosition(ref, enabled);
  return (
    <div
      data-testid="view"
      data-scroll-restoration-id={scrollId}
      data-returning={returning}
      ref={(element) => {
        if (!element || ref.current === element) return;
        ref.current = element;
        let top = 0;
        Object.defineProperty(element, 'scrollHeight', { get: () => height });
        Object.defineProperty(element, 'scrollTop', {
          get: () => top,
          set: (value: number) => (top = Math.max(0, Math.min(value, height))),
        });
      }}
    >
      <div />
    </div>
  );
};

beforeEach(() => {
  vi.useFakeTimers();
  height = 0;
  Object.assign(state, {
    pathname: '/workspace/viewer/pagepg',
    hash: '',
    saved: { scrollX: 0, scrollY: 900 },
  });
});
afterEach(() => {
  vi.useRealTimers();
});

it('waits for the body before it returns to the place that was being read', () => {
  const view = render(<View />).getByTestId('view');
  expect(view).toHaveAttribute('data-returning', 'true');
  expect(view.scrollTop).toBe(0);
  act(() => grow(400));
  expect(view.scrollTop).toBe(400);
  act(() => grow(2000));
  expect(view.scrollTop).toBe(900);
  // Something that loads late moves the page once more.
  view.scrollTop = 0;
  act(() => vi.advanceTimersByTime(50));
  expect(view.scrollTop).toBe(900);
});

it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])(
  'leaves the page to the reader from the first %s',
  (type) => {
    const view = render(<View />).getByTestId('view');
    act(() => grow(2000));
    fireEvent(window, new Event(type));
    view.scrollTop = 100;
    act(() => vi.advanceTimersByTime(50));
    act(() => grow(3000));
    expect(view.scrollTop).toBe(100);
  }
);

it('lets go once the height has settled', () => {
  const view = render(<View />).getByTestId('view');
  act(() => grow(2000));
  act(() => vi.advanceTimersByTime(1500));
  view.scrollTop = 100;
  act(() => vi.advanceTimersByTime(50));
  expect(view.scrollTop).toBe(100);
});

it('starts a page opened by a link at its top', () => {
  state.saved = undefined;
  const view = render(<View />).getByTestId('view');
  act(() => grow(2000));
  expect(view).toHaveAttribute('data-returning', 'false');
  expect(view.scrollTop).toBe(0);
});

it('leaves a link to a block, and a view that is turned off, alone', () => {
  state.hash = 'block=targetbl';
  const block = render(<View />);
  expect(block.getByTestId('view')).toHaveAttribute('data-returning', 'false');
  block.unmount();
  state.hash = '';
  const off = render(<View enabled={false} />).getByTestId('view');
  expect(off).toHaveAttribute('data-returning', 'false');
  expect(off).not.toHaveAttribute('data-scroll-restoration-id');
});

it('keeps the place of the page under a dialog', () => {
  state.pathname = '/workspace/viewer/pagepg/modal/recordrc';
  render(<View />);
  expect(state.askedFor).toBe('page:/workspace/viewer/pagepg');
});
