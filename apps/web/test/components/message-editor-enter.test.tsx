import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageEditor } from '@colanode/ui/components/messages/message-editor';

vi.mock('@colanode/ui/editor/menus', () => ({ ToolbarMenu: () => null }));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

const onSubmit = vi.fn();
const field = () =>
  document.querySelector<HTMLElement & { editor: Editor }>('.ProseMirror')!;
const confirming = { keyCode: 229, which: 229 };
const plain = { keyCode: 13, which: 13 };

const write = async (text: string) => {
  render(
    <MessageEditor
      userId="viewerus"
      accountId="accountac"
      workspaceId="testwc"
      conversationId="chatch"
      rootId="chatch"
      onSubmit={onSubmit}
    />
  );
  await act(async () => {
    const { editor } = field();
    editor.commands.focus('end');
    editor.view.dispatch(editor.state.tr.insertText(text));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
const enter = (init: object) =>
  act(async () => {
    fireEvent.keyDown(field(), { key: 'Enter', ...init });
    await Promise.resolve();
  });

beforeEach(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  onSubmit.mockClear();
  Object.assign(window, { colanode: { executeQuery: async () => [] } });
});
afterEach(cleanup);

describe('Enter in the message editor', () => {
  it.each([
    ['text without a sign', '了解です'],
    ['an @ entry that matches', '締切は\uff20今日'],
    ['an @ entry that matches nothing', '締切は\uff20該当なし'],
  ])('does not send while confirming %s', async (_, text) => {
    await write(text);
    const before = field().editor.getJSON();
    await enter({ ...confirming, isComposing: false });
    await enter({ ...confirming, isComposing: true });
    await enter({ ...plain, isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(field().editor.getJSON()).toEqual(before);
  });

  it.each([
    ['text without a sign', '了解です'],
    ['an @ entry that matches nothing', '締切は\uff20該当なし'],
  ])('sends once on the next Enter after %s', async (_, text) => {
    await write(text);
    await enter(confirming);
    await enter(plain);
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it('chooses an entry instead of sending', async () => {
    await write('締切は\uff20今日');
    await enter(confirming);
    await enter(plain);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(field().editor.getText()).toBe(
      `締切は${new Date().toLocaleDateString()}`
    );
  });
});
