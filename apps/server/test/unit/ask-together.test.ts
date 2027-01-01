import { expect, it, vi } from 'vitest';

import { AskTogether } from '@colanode/server/lib/ask-together';

const setup = () => {
  const calls: { items: string[]; end: PromiseWithResolvers<number> }[] = [];
  const together = new AskTogether((_key: string, items: string[]) => {
    const end = Promise.withResolvers<number>();
    calls.push({ items, end });
    return end.promise;
  });
  return { calls, together };
};

it('answers the first one at once, and those who ask meanwhile together', async () => {
  const { calls, together } = setup();
  const first = together.ask('a', 'one');
  expect(calls.map(({ items }) => items)).toEqual([['one']]);
  const later = [together.ask('a', 'two'), together.ask('a', 'three')];
  const other = together.ask('b', 'four');
  // Not what was being looked up before they asked, and not something else.
  expect(calls.map(({ items }) => items)).toEqual([['one'], ['four']]);

  calls[0]!.end.resolve(1);
  expect(await first).toBe(1);
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2]!.items).toEqual(['two', 'three']);
  calls[2]!.end.resolve(2);
  expect(await Promise.all(later)).toEqual([2, 2]);
  calls[1]!.end.resolve(3);
  expect(await other).toBe(3);

  // Nothing is kept for the next one.
  void together.ask('a', 'five');
  expect(calls[3]!.items).toEqual(['five']);
});

it('fails only for those who shared what failed', async () => {
  const { calls, together } = setup();
  const first = together.ask('a', 'one');
  const second = together.ask('a', 'two');
  calls[0]!.end.reject(new Error('lost'));
  await expect(first).rejects.toThrow('lost');
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  calls[1]!.end.resolve(2);
  expect(await second).toBe(2);
});
