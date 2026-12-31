import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { RichTextContent } from '@colanode/core';
import {
  NotSavedYetError,
  saveSharedPage,
} from '@colanode/ui/lib/shared-page-save';

const text = (value: string): RichTextContent => ({
  type: 'rich_text',
  blocks: {
    line: {
      id: 'line',
      type: 'paragraph',
      parentId: 'page',
      index: 'a0',
      content: [{ type: 'text', text: value }],
    },
  },
});

const failure = {
  success: false,
  error: { code: 'unknown', message: 'No answer' },
};
/** A server that has a body, and may lose what it is asked or answers. */
const server = { body: text('old'), revision: '1', reachable: true };
const edit = vi.fn();
const store = ({ content }: { content: RichTextContent }) => {
  server.body = content;
  server.revision = '2';
};

beforeEach(() => {
  Object.assign(server, { body: text('old'), revision: '1', reachable: true });
  edit.mockReset();
  vi.stubGlobal('colanode', {
    executeMutation: async (input: { action: string }) => {
      if (input.action === 'edit') return edit(input);
      if (!server.reachable) return failure;
      return {
        success: true,
        output: {
          action: 'read',
          page: {
            content: server.body,
            revision: server.revision,
            canEdit: true,
          },
        },
      };
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const save = () => saveSharedPage('me', 'page', text('new'), '1');

it('takes it as saved when only the answer was lost', async () => {
  edit.mockImplementation(async (input) => {
    store(input);
    return failure;
  });
  await expect(save()).resolves.toEqual({ revision: '2', locked: false });
  expect(edit).toHaveBeenCalledOnce();
});

it('sends it again when it did not arrive', async () => {
  edit.mockRejectedValueOnce(new Error('cut off'));
  edit.mockImplementation(async (input) => {
    store(input);
    return { success: true, output: { action: 'edit', revision: '2' } };
  });
  await expect(save()).resolves.toEqual({ revision: '2', locked: false });
  expect(edit).toHaveBeenCalledTimes(2);
});

it('writes nothing over what someone else wrote', async () => {
  edit.mockImplementation(async () => {
    Object.assign(server, { body: text('theirs'), revision: '9' });
    return failure;
  });
  const saving = expect(save()).rejects;
  await saving.toThrow('Someone else changed this page');
  expect(edit).toHaveBeenCalledOnce();
  expect(server.body).toEqual(text('theirs'));
});

it('leaves it for later when the server cannot be reached', async () => {
  server.reachable = false;
  edit.mockResolvedValue(failure);
  await expect(save()).rejects.toBeInstanceOf(NotSavedYetError);
  expect(edit).toHaveBeenCalledOnce();
});
