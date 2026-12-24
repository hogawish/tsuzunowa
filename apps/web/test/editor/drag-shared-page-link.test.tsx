import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { EditorContent } from '@tiptap/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock(import('@tanstack/react-router'), async (importOriginal) => ({
  ...(await importOriginal()),
  Link: (({ children }: { children: ReactNode }) => (
    <a href="https://example.com/child">{children}</a>
  )) as never,
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'user1', workspaceId: 'workspace1' }),
}));

import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { sharedPageReferenceNodes } from '@colanode/ui/editor/extensions/shared-page-reference';
import { SharedChildPagesContext } from '@colanode/ui/editor/renderers/shared-page-link';

// The place of a page is not saved from a shared page.
it.each([
  ['does not start for people who can edit', true],
  ['is the one of the browser for people who can read', false],
])('the drag of a page in a shared page %s', async (_, editable) => {
  const editor = new Editor({
    editable,
    extensions: [
      TiptapDocument,
      TiptapText,
      ParagraphNode,
      ...sharedPageReferenceNodes,
    ],
    content: { type: 'doc', content: [{ type: 'page', attrs: { id: 'a' } }] },
  });
  const pages = new Map([['a', { id: 'a', name: 'Plans' }]]) as never;
  const view = render(
    <SharedChildPagesContext.Provider value={pages}>
      <EditorContent editor={editor} />
    </SharedChildPagesContext.Provider>
  );
  try {
    const link = await waitFor(() => {
      const found = view.container.querySelector('a');
      expect(found).not.toBeNull();
      return found!;
    });
    // False when the page called preventDefault().
    expect(fireEvent.dragStart(link)).toBe(!editable);
  } finally {
    view.unmount();
    act(() => editor.destroy());
  }
});
