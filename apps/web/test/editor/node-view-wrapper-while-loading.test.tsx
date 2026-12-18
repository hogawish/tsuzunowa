import { act, render, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { EditorContent } from '@tiptap/react';
import { expect, it, vi } from 'vitest';

// The embedded database's node is not in the local store.
vi.mock(import('@tanstack/react-db'), async (importOriginal) => ({
  ...(await importOriginal()),
  useLiveQuery: () => ({ isLoading: false, data: undefined }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'user1',
    collections: { nodes: {} },
    groupRoles: {},
  }),
}));
vi.mock('@colanode/ui/contexts/server', () => ({ useChatEnabled: () => true }));
vi.mock('@colanode/ui/hooks/use-roots-syncing', () => ({
  useRootsSyncing: () => true,
}));

import { DatabaseNode } from '@colanode/ui/editor/extensions/database';

it('wraps an embedded database whose node is missing', async () => {
  const editor = new Editor({
    extensions: [TiptapDocument, TiptapText, DatabaseNode],
    content: {
      type: 'doc',
      content: [{ type: 'database', attrs: { id: '01dbnothere00db' } }],
    },
  });
  const view = render(<EditorContent editor={editor} />);
  try {
    const host = await waitFor(() => {
      const el = view.container.querySelector('database');
      expect(el?.firstElementChild).not.toBeNull();
      return el!;
    });
    // TipTap throws "Please use the NodeViewWrapper component for your node
    // view." when the rendered child is not the wrapper, which takes the whole
    // page down through the route's error boundary.
    expect(
      host.firstElementChild!.hasAttribute('data-node-view-wrapper')
    ).toBe(true);
  } finally {
    view.unmount();
    act(() => editor.destroy());
  }
});
