import { render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { DocumentState, LocalNode } from '@colanode/client/types';
import { richTextContentSchema } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/components/documents/document-block-menu', () => ({
  DocumentBlockMenu: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/editor/menus', () => ({
  ActionMenu: () => null,
  ToolbarMenu: () => null,
}));

const emptyState = encodeState(new YDoc().getState());
it.each([null, { id: 'page', revision: '0', state: emptyState }])(
  'shows late remote updates even with an absent or unchanged snapshot (%s)',
  async (state: DocumentState | null) => {
    const executeMutation = vi.fn();
    window.colanode = { executeMutation } as never;
    const node = {
      id: 'page',
      rootId: 'space',
      type: 'page',
      name: 'Restored page',
    } as LocalNode;
    const workspace = {
      userId: 'actor',
      accountId: 'account',
      workspaceId: 'workspace',
      collections: {},
    } as never;
    const view = (
      updates: { id: string; documentId: string; data: string }[]
    ) => (
      <WorkspaceContext.Provider value={workspace}>
        <DocumentEditor
          node={node}
          state={state}
          updates={updates}
          canEdit={false}
        />
      </WorkspaceContext.Provider>
    );
    const rendered = render(view([]));
    await waitFor(() =>
      expect(document.querySelector('.tiptap')).not.toBeNull()
    );
    const remote = new YDoc();
    remote.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: {
        block: {
          id: 'block',
          parentId: 'page',
          index: 'a0',
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Restored from the server after rejoining' },
          ],
        },
      },
    });
    rendered.rerender(
      view([
        {
          id: 'remote-update',
          documentId: 'page',
          data: encodeState(remote.getState()),
        },
      ])
    );
    await screen.findByText('Restored from the server after rejoining');
    expect(executeMutation).not.toHaveBeenCalled();
  }
);
