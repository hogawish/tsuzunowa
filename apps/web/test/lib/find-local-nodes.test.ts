import { afterEach, expect, it, vi } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import { findLocalNodes } from '@colanode/ui/lib/transfer/client';

afterEach(() => vi.unstubAllGlobals());

const answer = (executeMutation: () => Promise<unknown>) => {
  const executeQuery = vi.fn(async () => []);
  vi.stubGlobal('window', { colanode: { executeMutation, executeQuery } });
  return executeQuery;
};
const ids = [generateId(IdType.File), generateId(IdType.Page)];

it('does not take a file for gone while nobody could be asked', async () => {
  const query = answer(async () => ({
    success: true,
    output: { status: 'failed' },
  }));
  await expect(findLocalNodes('me', ids)).rejects.toThrow(/not on this device/);
  expect(query).not.toHaveBeenCalled();
});

it('looks here once the server has answered, or cannot be asked this', async () => {
  const known = vi.fn(async () => ({
    success: true,
    output: { status: 'missing' },
  }));
  answer(known);
  expect(await findLocalNodes('me', ids)).toEqual([]);
  // Only files are left out of the sync.
  expect(known).toHaveBeenCalledTimes(1);
  // A tab from before an update may own the data. It reads files with the sync.
  answer(() => Promise.reject(new Error('Unknown mutation')));
  expect(await findLocalNodes('me', ids)).toEqual([]);
});
