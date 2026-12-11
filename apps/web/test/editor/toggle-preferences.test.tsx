import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { EditorContent, useEditor } from '@tiptap/react';
import { expect, it, vi } from 'vitest';

import { Metadata } from '@colanode/client/types';
import { collections } from '@colanode/ui/collections';
import {
  buildMetadataKey,
  createMetadataCollection,
} from '@colanode/ui/collections/metadata';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ToggleNode } from '@colanode/ui/editor/extensions/toggle';
import { ToggleRenderer } from '@colanode/ui/editor/renderers/toggle';
import { revealEditorToggles } from '@colanode/ui/lib/block-links';

vi.mock('@colanode/ui/collections', () => ({
  collections: {},
}));

const toggle = {
  type: 'toggle',
  attrs: { id: 'toggle' },
  content: [
    {
      type: 'paragraph',
      attrs: { id: 'summary' },
      content: [{ type: 'text', text: 'Summary' }],
    },
    {
      type: 'paragraph',
      attrs: { id: 'body' },
      content: [{ type: 'text', text: 'Nested content' }],
    },
  ],
};

const EditableToggle = ({ onUpdate }: { onUpdate: () => void }) => {
  const editor = useEditor({
    extensions: [Document, Paragraph, Text, IdExtension, ToggleNode],
    content: { type: 'doc', content: [toggle] },
    onUpdate,
  });

  return <EditorContent editor={editor} />;
};

it('restores a personal toggle preference in both modes without changing the document', async () => {
  const saved = new Map<string, Metadata>();
  const subscribers = new Set<(event: unknown) => void>();
  const publish = (event: unknown) =>
    subscribers.forEach((subscriber) => subscriber(event));
  const executeMutation = vi.fn(
    async (input: {
      type: string;
      namespace: string;
      key: string;
      value?: string;
    }) => {
      const key = buildMetadataKey(input.namespace, input.key);
      if (input.type === 'metadata.update' && input.value !== undefined) {
        const metadata = {
          namespace: input.namespace,
          key: input.key,
          value: input.value,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: null,
        };
        saved.set(key, metadata);
        publish({ type: 'metadata.updated', metadata });
      } else if (input.type === 'metadata.delete') {
        const metadata = saved.get(key);
        if (metadata) {
          saved.delete(key);
          publish({ type: 'metadata.deleted', metadata });
        }
      } else {
        throw new Error(`Unexpected mutation ${input.type}`);
      }
      return { success: true };
    }
  );

  vi.stubGlobal('colanode', {
    executeQuery: async () => [...saved.values()],
    executeMutation,
  });
  vi.stubGlobal('eventBus', {
    subscribe: (subscriber: (event: unknown) => void) => {
      subscribers.add(subscriber);
      return subscriber;
    },
    unsubscribe: (subscriber: (event: unknown) => void) =>
      subscribers.delete(subscriber),
  });

  const reloadPreferences = async () => {
    subscribers.clear();
    Object.defineProperty(collections, 'metadata', {
      value: createMetadataCollection(),
      configurable: true,
    });
    await collections.metadata.preload();
  };
  const asUser = (userId: string, children: React.ReactNode) => (
    <WorkspaceContext.Provider
      value={{ userId } as React.ContextType<typeof WorkspaceContext>}
    >
      {children}
    </WorkspaceContext.Provider>
  );

  await reloadPreferences();
  const onUpdate = vi.fn();
  const editor = render(
    asUser('reader-a', <EditableToggle onUpdate={onUpdate} />)
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Collapse' }));
  await screen.findByRole('button', { name: 'Expand' });
  expect(saved.get('reader-a.toggle-open.toggle')?.value).toEqual('false');
  expect(onUpdate).not.toHaveBeenCalled();
  editor.unmount();

  await reloadPreferences();
  const view = render(
    asUser('reader-a', <ToggleRenderer node={toggle} keyPrefix={null} />)
  );
  const details = screen.getByText('Summary').closest('details')!;
  await waitFor(() => expect(details.open).toBe(false));

  view.rerender(
    asUser('reader-b', <ToggleRenderer node={toggle} keyPrefix={null} />)
  );
  await waitFor(() => expect(details.open).toBe(true));
  fireEvent.click(screen.getByText('Summary'));
  await waitFor(() =>
    expect(saved.get('reader-b.toggle-open.toggle')?.value).toBe('false')
  );
  view.unmount();

  await reloadPreferences();
  const reopened = render(
    asUser('reader-b', <EditableToggle onUpdate={onUpdate} />)
  );
  await screen.findByRole('button', { name: 'Expand' });
  act(() => revealEditorToggles(screen.getByText('Nested content')));
  await screen.findByRole('button', { name: 'Collapse' });
  await waitFor(() =>
    expect(saved.has('reader-b.toggle-open.toggle')).toBe(false)
  );
  expect(saved.get('reader-a.toggle-open.toggle')?.value).toBe('false');
  expect(onUpdate).not.toHaveBeenCalled();
  reopened.unmount();
});
