import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { addFiles, addFileToPage } from '@colanode/ui/lib/add-files';

const executeMutation = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('colanode', { executeMutation });
});
afterEach(() => vi.unstubAllGlobals());

const context = { userId: 'me', documentId: 'page' };
const tempFile = { id: 'temp', name: 'a.txt' } as never;

it('says which file was not added, and adds that one when tried again', async () => {
  const add = vi
    .fn(async (_file: { name: string }) => {})
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(new Error('No space left'));
  await addFiles([{ name: 'one' }, { name: 'two' }, { name: 'three' }], add);
  expect(add).toHaveBeenCalledTimes(3);
  const [title, options] = toast.error.mock.calls[0]!;
  expect(title).toContain('two');
  expect(options.description).toBe('No space left');
  options.action.onClick();
  await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
  expect(add).toHaveBeenLastCalledWith({ name: 'two' });
  expect(toast.error).toHaveBeenCalledOnce();
});

it('leaves no file behind that is in no page', async () => {
  const editor = { isDestroyed: false };
  executeMutation.mockImplementationOnce(async () => {
    editor.isDestroyed = true;
    return { success: true, output: { id: 'file' } };
  });
  executeMutation.mockResolvedValue({ success: true, output: null });
  const insert = vi.fn(() => true);
  await addFiles([{ name: 'a.txt' }], () =>
    addFileToPage(editor as never, context, tempFile, insert)
  );
  expect(insert).not.toHaveBeenCalled();
  expect(executeMutation).toHaveBeenLastCalledWith({
    type: 'node.delete',
    userId: 'me',
    nodeId: 'file',
  });
  // Trying again cannot help, so it is not offered.
  expect(toast.error.mock.calls[0]![1].action).toBeUndefined();
});
