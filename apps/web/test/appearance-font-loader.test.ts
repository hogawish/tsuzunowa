import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  FONT_LOAD_LIMIT_MS,
  isFontLoading,
  subscribeToFontLoading,
  whenIntroductionFontReady,
} from '@colanode/ui/lib/appearance-font-loader';

type Settle = { resolve: () => void; reject: (error: Error) => void };

const settles: Settle[] = [];
const load = vi.fn((_font: string, _text: string) => {
  return new Promise<void>((resolve, reject) =>
    settles.push({ resolve, reject })
  );
});

beforeEach(() => {
  vi.useFakeTimers();
  settles.length = 0;
  load.mockClear();
  Object.assign(document, { fonts: { load } });
  document.body.innerHTML = '<p>山と川と山</p><h2>Notes</h2>';
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'fonts');
  document.body.innerHTML = '';
});

const flush = () => vi.advanceTimersByTimeAsync(0);

it('applies once, after every family has the characters on the page', async () => {
  const apply = vi.fn();
  const changed = vi.fn();
  const unsubscribe = subscribeToFontLoading(changed);
  whenIntroductionFontReady(apply);

  expect(load.mock.calls).toEqual([
    ['1em "Noto Serif JP Variable"', '山と川Notes'],
    ['1em "Fraunces Variable"', '山と川Notes'],
  ]);
  expect(isFontLoading()).toBe(true);

  settles[0]!.resolve();
  await flush();
  expect(apply).not.toHaveBeenCalled();

  settles[1]!.resolve();
  await flush();
  expect(apply).toHaveBeenCalledOnce();
  expect(isFontLoading()).toBe(false);
  expect(changed).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(FONT_LOAD_LIMIT_MS);
  expect(apply).toHaveBeenCalledOnce();
  unsubscribe();
});

it('applies when a file fails', async () => {
  const apply = vi.fn();
  whenIntroductionFontReady(apply);
  settles[0]!.reject(new Error('offline'));
  settles[1]!.resolve();
  await flush();
  expect(apply).toHaveBeenCalledOnce();
  expect(isFontLoading()).toBe(false);
});

it('applies when the files take too long', async () => {
  const apply = vi.fn();
  whenIntroductionFontReady(apply);
  await vi.advanceTimersByTimeAsync(FONT_LOAD_LIMIT_MS - 1);
  expect(apply).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(apply).toHaveBeenCalledOnce();
  expect(isFontLoading()).toBe(false);
});

it('drops the wait when another font is chosen first', async () => {
  const apply = vi.fn();
  const cancel = whenIntroductionFontReady(apply);
  cancel();
  expect(isFontLoading()).toBe(false);
  settles.forEach(({ resolve }) => resolve());
  await flush();
  expect(apply).not.toHaveBeenCalled();
  expect(isFontLoading()).toBe(false);
});
